import { inspect } from 'node:util';
import type { AgentClient } from '@hale/agent';
import type { RegistrationWindow } from '@hale/db';
import { schema } from '@hale/db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FamilyTextRecipient } from '~/lib/channel/family-recipients';
import { FakeTransport } from '~/lib/channel/intake/transport';
import { OPT_OUT_LINE as NUDGE_OPT_OUT } from '~/lib/channel/opt-out';
import { threadProactiveMessage } from '~/lib/channel/thread';
import { encryptString } from '~/lib/crypto/string-cipher';
import type { LiveRegistrationReading } from '~/lib/registration/live-reading';
import type { RegistrationReader } from '~/lib/registration/read';
import type { FetchPage } from '~/lib/registration/verify-sweep';
import type { DateUnconfirmedInput } from './date-unconfirmed-compose.js';
import type { EveningComposeInput } from './evening-compose.js';
import { headsUpMissFromAfter } from './heads-up-compose.js';
import type { MorningComposeInput } from './morning-compose.js';
import type { RegistrationNoteFacts } from './note-compose.js';
import {
  type LiveSequence,
  MAX_SEQUENCE_FAMILIES_PER_RUN,
  type SequenceFamily,
  type SequenceRunDeps,
  defaultSequenceRunDeps,
  runRegistrationSequenceCron,
} from './run.js';
import { GO_LEAD_MINUTES } from './schedule.js';
import type { SequenceChild } from './shortlist.js';

/**
 * VIL-242 · M7 — the registration sequence sweep.
 *
 * The properties under test are the ones a re-fired cron, a moved municipal date or a
 * declined shortlist would break:
 *
 *   - the CLAIM is minted before the shortlist is drafted, so a double tick cannot
 *     produce two approval cards for one window;
 *   - a leg is idempotent per (family, window, leg) at the ledger, so a tick that runs
 *     twice inside one interval sends once;
 *   - the two urgent legs cross quiet hours and nothing else does;
 *   - a moved `open_at` re-anchors the whole ladder, because every leg is computed from
 *     the LIVE window row at send time rather than materialized;
 *   - dark by default: unarmed, the sweep does not even select a family.
 */

const TZ = 'America/Toronto';
/** Tuesday 15 Sept 2026, 06:30 Toronto. */
const OPEN_AT = new Date('2026-09-15T10:30:00.000Z');
/** 10:00 Toronto on 5 Sept — inside the family's shortlist slot, 10 days out. */
const PROPOSAL_TICK = new Date('2026-09-05T14:00:00.000Z');
/** 10:00 Toronto on 8 Sept — inside the heads-up interval. */
const HEADS_UP_TICK = new Date('2026-09-08T14:00:00.000Z');
/** 19:00 Toronto on 14 Sept — the battle-plan slot, inside quiet hours it is not. */
const BATTLE_PLAN_TICK = new Date('2026-09-14T23:00:00.000Z');
/** 06:20 Toronto on 15 Sept — inside quiet hours, inside the go interval. */
const GO_TICK = new Date('2026-09-15T10:20:00.000Z');

function win(overrides: Partial<RegistrationWindow> = {}): RegistrationWindow {
  return {
    id: 'w-1',
    municipality: 'richmond_hill',
    programDomain: 'rec_program',
    cycleLabel: 'Fall 2026',
    previewAt: null,
    residentOpenAt: null,
    openAt: OPEN_AT,
    residentPriorityDays: null,
    waitlistResponseHours: 36,
    ageMinMonths: 36,
    ageMaxMonths: 72,
    sourceUrl: 'https://www.richmondhill.ca/en/things-to-do/Community-Recreation-Guide.aspx',
    verifiedAt: new Date('2026-07-30T04:00:00.000Z'),
    notes: null,
    createdAt: PROPOSAL_TICK,
    updatedAt: PROPOSAL_TICK,
    ...overrides,
  } as RegistrationWindow;
}

function family(overrides: Partial<SequenceFamily> = {}): SequenceFamily {
  return {
    familyId: 'fam-1',
    parentUserId: 'user-1',
    areaCoarse: 'L4B',
    timeZone: TZ,
    ...overrides,
  };
}

/** Maya, 4 years old on the proposal tick — squarely inside the 3-to-6 band. */
const CHILDREN: SequenceChild[] = [
  { id: 'child-1', name: 'Maya', dateOfBirth: '2022-05-01', dobPrecision: 'exact' },
];

function live(overrides: Partial<LiveSequence> = {}): LiveSequence {
  return {
    sequenceId: 'seq-1',
    familyId: 'fam-1',
    parentUserId: 'user-1',
    timeZone: TZ,
    areaCoarse: 'L4B',
    window: win(),
    optIn: 'opted_in',
    outcome: null,
    waitlistPosition: null,
    waitlistStartedAt: null,
    // VIL-338 — unbound is the default, and it is the state the thirteen non-portal
    // municipalities are in forever.
    courseUrl: null,
    courseOpensAt: null,
    readinessReady: null,
    lastReading: null,
    // The scheduled re-read is not due in these cases: they pin the send-time check on
    // its own. date-recheck.pglite.test.ts drives the re-read.
    nextCheckAt: new Date('2099-01-01T00:00:00.000Z'),
    pendingChange: null,
    parentAsked: false,
    ...overrides,
  };
}

interface Harness {
  deps: SequenceRunDeps;
  transport: FakeTransport;
  writes: Array<{ table: unknown; payload: Record<string, unknown> }>;
  dedupeKeys: Set<string>;
  claims: Array<{ familyId: string; windowId: string }>;
  drafts: Array<Record<string, unknown>>;
  released: string[];
  /** MEM-10 · promises opened, and promises closed, in call order. */
  promised: Array<{ kind: string; summary: string; dueAt: Date; channelMessageId: string | null }>;
  kept: Array<{ kind: string; channelMessageId: string | null }>;
  /** Every leg that landed in the parent's own text thread (lib/channel/thread.ts). */
  threaded: Array<{ familyId: string; parentUserId: string; body: string }>;
  /** VIL-338 · every guarded anchor refresh the battle-plan read caused. */
  anchors: Array<{ sequenceId: string; courseUrl: string; courseOpensAt: Date }>;
  /** Facts handed to the evening composer. The stub writes these; it does not call a model. */
  composed: EveningComposeInput[];
  composedMorning: MorningComposeInput[];
  /** VIL-543 · facts handed to the note writer, in order. */
  notes: RegistrationNoteFacts[];
  /** VIL-423 · facts handed to the date-unconfirmed writer, in order. */
  unconfirmed: DateUnconfirmedInput[];
}

function harness(
  options: {
    families?: SequenceFamily[];
    windows?: RegistrationWindow[];
    sequences?: LiveSequence[];
    children?: SequenceChild[];
    claimedWindowIds?: Set<string>;
    /** A claim that loses the race returns null, exactly as ON CONFLICT DO NOTHING does. */
    claimReturnsNull?: boolean;
    draftThrows?: boolean;
    /** What the reconciliation gate says about the wire body (VIL-293). Empty is the
     * ordinary answer: a leg's claim is matched by the live sequence sending it. */
    unbacked?: Awaited<ReturnType<SequenceRunDeps['refuseUnbackedSend']>>;
    enrolled?: boolean;
    consented?: boolean;
    /** The family's textable parent seats. One primary parent unless a test says
     * otherwise (channel/family-recipients.ts is the prod reader). */
    recipients?: FamilyTextRecipient[];
    /** Per-parent watch consent, for the households where the two seats differ. */
    consentedFor?: (parentUserId: string) => boolean;
    /** Per-parent enrolment, same reason. */
    enrolledFor?: (parentUserId: string) => boolean;
    /** Per-parent numbers, so a two-parent household's sends are tellable apart. */
    phones?: Record<string, string>;
    transport?: FakeTransport;
    /** VIL-338 · the send-time course read. Absent means "this test's sequences are
     * unbound", and the default THROWS so a read nobody expected is a failure rather
     * than a quietly empty page. */
    fetchBody?: FetchPage;
    /** The speak-lane client. Undefined uses a client the stub composer never calls.
     * Null is the unconfigured key: the evening text is unwritten and nothing is sent. */
    client?: AgentClient | null;
    /** Facts in, one text out. Undefined records the facts and returns a sendable stub. */
    composeEvening?: SequenceRunDeps['composeEvening'];
    /** The morning-of composer. Undefined records the facts and returns a sendable stub. */
    composeMorning?: SequenceRunDeps['composeMorning'];
    composeHeadsUp?: SequenceRunDeps['composeHeadsUp'];
    /** The note writer. Undefined records the facts and returns `composed note <kind>`. */
    writeNote?: SequenceRunDeps['writeNote'];
    /** The already-open retry's wall clock. */
    clock?: () => Date;
    /** VIL-423 · the date check's reader factory. The default throws, so a read while
     * REGISTRATION_DATE_CHECK is off is a failure rather than a silent page fetch. */
    createDateReader?: SequenceRunDeps['createDateReader'];
    composeDateUnconfirmed?: SequenceRunDeps['composeDateUnconfirmed'];
  } = {},
): Harness {
  const writes: Harness['writes'] = [];
  const dedupeKeys = new Set<string>();
  const claims: Harness['claims'] = [];
  const drafts: Harness['drafts'] = [];
  const released: string[] = [];
  const promised: Harness['promised'] = [];
  const kept: Harness['kept'] = [];
  const threaded: Harness['threaded'] = [];
  const anchors: Harness['anchors'] = [];
  const composed: EveningComposeInput[] = [];
  const composedMorning: MorningComposeInput[] = [];
  const notes: RegistrationNoteFacts[] = [];
  const unconfirmed: DateUnconfirmedInput[] = [];
  const transport = options.transport ?? new FakeTransport();

  const deps: SequenceRunDeps = {
    refuseUnbackedSend: async () => options.unbacked ?? [],
    selectFamilies: async () => options.families ?? [family()],
    loadChildren: async () => options.children ?? CHILDREN,
    loadWindows: async () => options.windows ?? [],
    loadClaimedWindowIds: async () => options.claimedWindowIds ?? new Set<string>(),
    claimWindow: async (_db, input) => {
      if (options.claimReturnsNull) return null;
      claims.push({ familyId: input.familyId, windowId: input.windowId });
      return `seq-${claims.length}`;
    },
    draftShortlist: async (_db, input) => {
      if (options.draftThrows) throw new Error('reviewer unavailable');
      drafts.push(input as unknown as Record<string, unknown>);
      return `action-${drafts.length}`;
    },
    attachAction: async () => {},
    releaseClaim: async (_db, sequenceId) => {
      released.push(sequenceId);
    },
    loadLiveSequences: async () => options.sequences ?? [],
    /** SEAM: prod reads family_members ⋈ users ⋈ parent_channels
     * (channel/family-recipients.ts). The default is the ONE parent the fixture's own
     * row names, per family — a constant here would text one household's parent about
     * another's window the moment a case has two families. */
    loadRecipients: async (_db, familyId) =>
      options.recipients ?? [
        {
          parentUserId:
            (options.sequences ?? []).find((sequence) => sequence.familyId === familyId)
              ?.parentUserId ??
            (options.families ?? [family()]).find((row) => row.familyId === familyId)
              ?.parentUserId ??
            'user-1',
          timeZone: TZ,
          role: 'primary_parent',
        },
      ],
    buildGate: () => ({
      channelEnrolled: async (parentUserId) =>
        options.enrolledFor?.(parentUserId) ?? options.enrolled ?? true,
      watchConsentGranted: async (parentUserId) =>
        options.consentedFor?.(parentUserId) ?? options.consented ?? true,
      countProactiveSends: async () => 0,
      proactiveSentSince: async () => false,
      parentTimeZone: async (parentUserId) =>
        (options.recipients ?? []).find((r) => r.parentUserId === parentUserId)?.timeZone ?? TZ,
    }),
    dedupeActive: async (_db, key) => dedupeKeys.has(key),
    resolveSendablePhone: async (_db, parentUserId) =>
      options.phones?.[parentUserId] ?? '+14165550100',
    recordSend: async (_db, write) => {
      writes.push({
        table: schema.channelMessages,
        payload: write as unknown as Record<string, unknown>,
      });
      dedupeKeys.add(write.dedupeKey);
      return `msg-${writes.length}`;
    },
    audit: async (_db, row) => {
      writes.push({ table: schema.auditLog, payload: row as unknown as Record<string, unknown> });
    },
    transport,
    // MEM-10 · the ledger seam. Recorded rather than executed: the writer's own contract
    // is unit-tested in lib/commitments/ledger.test.ts, and what this ladder owes is
    // that the promise is opened by the leg that SAYS it and closed by the leg that
    // KEEPS it — with the message id each time.
    recordCommitment: async (_db, input) => {
      promised.push({
        kind: input.kind,
        summary: input.summary,
        dueAt: input.dueAt,
        channelMessageId: input.channelMessageId,
      });
      return { status: 'recorded', commitmentId: `commitment-${promised.length}` };
    },
    fulfillCommitment: async (_db, input) => {
      kept.push({ kind: input.kind, channelMessageId: input.channelMessageId });
      return { status: 'closed', commitmentIds: ['commitment-1'] };
    },
    threadMessage: async (_db, input) => {
      threaded.push(input);
      return 'conv-1';
    },
    fetchBody:
      options.fetchBody ??
      (async (url) => {
        throw new Error(`unexpected course read: ${url}`);
      }),
    // SEAM: prod's refresh is `UPDATE ... WHERE id = $id AND course_url = $url AND
    // course_opens_at IS DISTINCT FROM $new RETURNING id` — the guard is what makes a
    // double tick a no-op and what makes a link pasted DURING the read lose nothing.
    refreshCourseAnchor: async (_db, input) => {
      anchors.push({
        sequenceId: input.sequenceId,
        courseUrl: input.courseUrl,
        courseOpensAt: input.courseOpensAt,
      });
      return true;
    },
    client:
      options.client === undefined
        ? ({
            messages: {
              create: async () => {
                throw new Error('compose is injected');
              },
            },
          } as unknown as AgentClient)
        : options.client,
    loadLanguage: async () => 'en',
    // This harness has no readings table. A stored window is the anchor these cases pin.
    loadPageReading: async () => null,
    composeEvening:
      options.composeEvening ??
      (async (_client, facts) => {
        composed.push(facts);
        return `composed evening ${facts.situation}`;
      }),
    composeMorning:
      options.composeMorning ??
      (async (_client, facts) => {
        composedMorning.push(facts);
        return `composed morning ${facts.situation} ${facts.link}`;
      }),
    composeHeadsUp:
      options.composeHeadsUp ??
      (async (_client, facts) =>
        `composed heads-up ${facts.window} for ${facts.who} ${facts.next}`),
    writeNote:
      options.writeNote ??
      (async (_db, _familyId, facts) => {
        notes.push(facts);
        return `composed note ${facts.kind}`;
      }),
    createDateReader:
      options.createDateReader ??
      (() => {
        throw new Error('unexpected date read');
      }),
    composeDateUnconfirmed:
      options.composeDateUnconfirmed ??
      (async (_client, facts) => {
        unconfirmed.push(facts);
        return `composed unconfirmed ${facts.why}`;
      }),
    saveDateWatch: async () => {
      throw new Error('unexpected date re-read');
    },
    composeDateMoved: async () => {
      throw new Error('unexpected change note');
    },
    ...(options.clock ? { clock: options.clock } : {}),
    loadHeadsUpMiss: async (_db, sequenceId) => {
      for (let index = writes.length - 1; index >= 0; index -= 1) {
        const write = writes[index];
        if (!write || write.table !== schema.auditLog) continue;
        if (write.payload.targetId !== sequenceId) continue;
        if (write.payload.actionTaken !== 'registration_heads_up_unwritten') continue;
        return headsUpMissFromAfter(write.payload.after);
      }
      return null;
    },
  };

  return {
    deps,
    transport,
    writes,
    dedupeKeys,
    claims,
    drafts,
    released,
    promised,
    kept,
    threaded,
    anchors,
    composed,
    composedMorning,
    notes,
    unconfirmed,
  };
}

function db() {
  return {} as never;
}

function auditActions(writes: Harness['writes']): string[] {
  return writes
    .filter((w) => w.table === schema.auditLog)
    .map((w) => String(w.payload.actionTaken));
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('the D21 dark-launch flag', () => {
  it('does nothing at all when neither the flag nor the allowlist is armed', async () => {
    const h = harness({ windows: [win()] });
    const result = await runRegistrationSequenceCron(db(), h.deps, PROPOSAL_TICK);
    expect(result.enabled).toBe(false);
    expect(h.claims).toEqual([]);
    expect(h.transport.sent).toHaveLength(0);
  });

  it('reads F14_ENABLED strictly, so a stored trailing newline stays OFF', async () => {
    // `vercel env add` from a piped echo stores 'true\n'.
    vi.stubEnv('F14_ENABLED', 'true\n');
    const h = harness({ windows: [win()] });
    expect((await runRegistrationSequenceCron(db(), h.deps, PROPOSAL_TICK)).enabled).toBe(false);
  });

  it('runs for an allowlisted family while the flag is off', async () => {
    vi.stubEnv('F14_FAMILY_ALLOWLIST', 'fam-1');
    const h = harness({ windows: [win()] });
    const result = await runRegistrationSequenceCron(db(), h.deps, PROPOSAL_TICK);
    expect(result.enabled).toBe(true);
    expect(h.claims).toHaveLength(1);
  });
});

describe('the shortlist proposal', () => {
  it('claims the window BEFORE drafting, so a double tick cannot mint two cards', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    const h = harness({ windows: [win()], claimReturnsNull: true });
    const result = await runRegistrationSequenceCron(db(), h.deps, PROPOSAL_TICK);
    // The claim lost the race (the unique index rejected it), so nothing was drafted.
    expect(h.drafts).toEqual([]);
    expect(result.proposed).toBe(0);
  });

  it('drafts one shortlist for the soonest unclaimed window', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    const h = harness({ windows: [win()] });
    const result = await runRegistrationSequenceCron(db(), h.deps, PROPOSAL_TICK);
    expect(result.proposed).toBe(1);
    expect(h.claims).toEqual([{ familyId: 'fam-1', windowId: 'w-1' }]);
    expect(h.drafts[0]).toMatchObject({
      familyId: 'fam-1',
      intentKind: 'registration_shortlist',
      childId: null,
    });
    // VIL-543 · the card is the model's, written from facts that carry the link.
    expect(h.drafts[0]?.rationale).toBe('composed note approval_card');
    expect(h.notes[0]).toMatchObject({
      kind: 'approval_card',
      link: 'https://www.richmondhill.ca/en/things-to-do/Community-Recreation-Guide.aspx',
    });
    expect(auditActions(h.writes)).toContain('registration_shortlist_drafted');
  });

  it('drafts no card and releases the claim when the card cannot be written', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    const h = harness({ windows: [win()], writeNote: async () => null });
    const result = await runRegistrationSequenceCron(db(), h.deps, PROPOSAL_TICK);
    expect(h.drafts).toEqual([]);
    expect(h.released).toEqual(['seq-1']);
    expect(result.proposed).toBe(0);
    expect(auditActions(h.writes)).not.toContain('registration_shortlist_drafted');
  });

  it('enumerates THREE texts on the card for a town with no portal Hale can read', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    const h = harness({ windows: [win()] });
    await runRegistrationSequenceCron(db(), h.deps, PROPOSAL_TICK);
    // Richmond Hill is one of the thirteen: no readiness leg will ever fire for them,
    // and the texts the approval enumerates are the one thing the approval IS. Kills
    // facts that name a portal from anywhere but this window's own municipality.
    expect(h.notes[0]).toMatchObject({
      kind: 'approval_card',
      texts: [
        { text: 'week_ahead', daysBefore: 7 },
        { text: 'evening_before' },
        { text: 'just_before_open', minutesBefore: 15 },
      ],
      courseLinkTip: false,
    });
  });

  it('proposes at most ONE window per family per run', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    const second = win({ id: 'w-2', cycleLabel: 'Fall 2026 Swim', programDomain: 'swim' });
    const h = harness({ windows: [win(), second] });
    await runRegistrationSequenceCron(db(), h.deps, PROPOSAL_TICK);
    expect(h.claims).toHaveLength(1);
  });

  it('never re-proposes a window it has already claimed', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    const h = harness({ windows: [win()], claimedWindowIds: new Set(['w-1']) });
    await runRegistrationSequenceCron(db(), h.deps, PROPOSAL_TICK);
    expect(h.claims).toEqual([]);
  });

  it('proposes ONE window at a time, not one more on every tick of the slot', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    // The slot is a whole HOUR and the cron ticks every five minutes. Without this
    // rule the second tick would claim the next window, and a family with three
    // matched dates would wake up to three approval cards fifteen minutes apart.
    const second = win({ id: 'w-2', cycleLabel: 'Fall 2026 Swim', programDomain: 'swim' });
    const h = harness({ windows: [win(), second], claimedWindowIds: new Set(['w-1']) });
    await runRegistrationSequenceCron(db(), h.deps, PROPOSAL_TICK);
    expect(h.claims).toEqual([]);
  });

  it('only proposes inside the family’s local shortlist slot', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    // 15:00 Toronto — a perfectly ordinary tick, and not the slot.
    const h = harness({ windows: [win()] });
    await runRegistrationSequenceCron(db(), h.deps, new Date('2026-09-05T19:00:00.000Z'));
    expect(h.claims).toEqual([]);
  });

  it('does not propose a window that is further out than the lead time', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    const distant = win({ openAt: new Date('2026-12-01T11:30:00.000Z') });
    const h = harness({ windows: [distant] });
    await runRegistrationSequenceCron(db(), h.deps, PROPOSAL_TICK);
    expect(h.claims).toEqual([]);
  });

  it('does not propose a window no child in the family fits', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    const h = harness({
      windows: [win()],
      children: [{ id: 'child-1', name: 'Ada', dateOfBirth: '2012-05-01', dobPrecision: 'exact' }],
    });
    await runRegistrationSequenceCron(db(), h.deps, PROPOSAL_TICK);
    expect(h.claims).toEqual([]);
  });

  it('releases the claim when the draft fails, so the next tick can retry', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    const h = harness({ windows: [win()], draftThrows: true });
    const result = await runRegistrationSequenceCron(db(), h.deps, PROPOSAL_TICK);
    // A claim with no shortlist behind it would block M4's nudge AND never run a leg:
    // the family would go silent about a date they were owed.
    expect(h.released).toEqual(['seq-1']);
    expect(result.proposed).toBe(0);
    expect(result.failed).toBe(1);
  });
});

describe('the legs', () => {
  it('sends the heads-up without an opt-out line', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    const h = harness({ sequences: [live({ optIn: 'pending' })] });
    const result = await runRegistrationSequenceCron(db(), h.deps, HEADS_UP_TICK);

    expect(result.sent).toBe(1);
    const body = h.transport.bodies()[0] as string;
    expect(body).toContain('Richmond Hill');
    expect(body).toContain('Maya');
    expect(body).not.toContain(NUDGE_OPT_OUT);
    expect(body).not.toContain('STOP to opt out.');
  });

  it('sends nothing when the heads-up draft is unwritten (VIL-488)', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    const h = harness({ sequences: [live()], composeHeadsUp: async () => null });
    const result = await runRegistrationSequenceCron(db(), h.deps, HEADS_UP_TICK);
    expect(result).toMatchObject({ sent: 0, unwritten: 1 });
    expect(h.transport.bodies()).toEqual([]);
    expect(h.promised).toEqual([]);
  });

  it('sends the heads-up on a later tick after three refusals, and only once', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    const calls: Array<string[] | null> = [];
    const h = harness({
      sequences: [live()],
      composeHeadsUp: async (_client, _facts, _familyId, options) => {
        calls.push(options?.note ? [...options.note.refusedBecause] : null);
        if (calls.length === 1) {
          options?.onUnwritten?.({
            priorDraft: 'Opens at 7 a.m.',
            refusedBecause: ['the page does not list a clock'],
          });
          return null;
        }
        return 'Registration opens Tuesday, September 15.';
      },
    });

    const missed = await runRegistrationSequenceCron(db(), h.deps, HEADS_UP_TICK);
    const sent = await runRegistrationSequenceCron(
      db(),
      h.deps,
      new Date(HEADS_UP_TICK.getTime() + 5 * 60_000),
    );
    const again = await runRegistrationSequenceCron(
      db(),
      h.deps,
      new Date(HEADS_UP_TICK.getTime() + 10 * 60_000),
    );

    expect(missed).toMatchObject({ sent: 0, unwritten: 1 });
    expect(sent.sent).toBe(1);
    expect(again).toMatchObject({ sent: 0, deduped: 1 });
    expect(calls).toEqual([null, ['the page does not list a clock']]);
    expect(h.transport.bodies()).toEqual(['Registration opens Tuesday, September 15.']);
  });

  it('does not send the heads-up once the window has closed, even when a refusal is waiting', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    let calls = 0;
    const h = harness({
      sequences: [live()],
      composeHeadsUp: async (_client, _facts, _familyId, options) => {
        calls += 1;
        options?.onUnwritten?.({
          priorDraft: 'Opens at 7 a.m.',
          refusedBecause: ['the page does not list a clock'],
        });
        return null;
      },
    });

    const missed = await runRegistrationSequenceCron(db(), h.deps, HEADS_UP_TICK);
    const closed = await runRegistrationSequenceCron(db(), h.deps, OPEN_AT);

    expect(missed).toMatchObject({ sent: 0, unwritten: 1 });
    expect(closed.sent).toBe(0);
    expect(calls).toBe(1);
    expect(h.transport.bodies()).toEqual([]);
  });

  it("puts the leg in the parent's own text thread, so their reply has an antecedent", async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    // The whole ladder is a conversation: the heads-up asks for a YES, the battle plan
    // is answered the morning of. `channel_messages` stores no body (rule #1), so a leg
    // that skips this is a question the coach can never see the parent answering.
    const h = harness({ sequences: [live({ optIn: 'pending' })] });
    await runRegistrationSequenceCron(db(), h.deps, HEADS_UP_TICK);

    expect(h.threaded).toHaveLength(1);
    expect(h.threaded[0]).toMatchObject({ familyId: 'fam-1', parentUserId: 'user-1' });
    expect(h.threaded[0]?.body).toContain('Richmond Hill');
    expect(h.transport.bodies()[0]).toContain(h.threaded[0]?.body ?? ' ');
  });

  it('threads the composed leg, and the wire does not add an opt-out line', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    const h = harness({ sequences: [live({ optIn: 'pending' })] });
    await runRegistrationSequenceCron(db(), h.deps, HEADS_UP_TICK);

    const wire = h.transport.bodies()[0] ?? '';
    expect(wire).not.toContain(NUDGE_OPT_OUT);
    expect(h.threaded[0]?.body).not.toContain(NUDGE_OPT_OUT);
    expect(wire).toContain(h.threaded[0]?.body ?? ' ');
  });

  it('threads nothing when the leg never reached a transport', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    // The positive control for the two above: a held leg is not something Hale said.
    const h = harness({ sequences: [live({ optIn: 'pending' })], enrolled: false });
    await runRegistrationSequenceCron(db(), h.deps, HEADS_UP_TICK);

    expect(h.transport.sent).toHaveLength(0);
    expect(h.threaded).toEqual([]);
  });

  it('writes the ledger row under its own category and its audit row (rule #6)', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    const h = harness({ sequences: [live()] });
    await runRegistrationSequenceCron(db(), h.deps, HEADS_UP_TICK);

    const ledger = h.writes.filter((w) => w.table === schema.channelMessages);
    expect(ledger).toHaveLength(1);
    expect(ledger[0]?.payload).toMatchObject({
      familyId: 'fam-1',
      parentUserId: 'user-1',
      channel: 'sms',
      category: 'registration_sequence',
      templateKey: 'registration_sequence:heads_up',
      status: 'queued',
    });
    // Never the rendered body (rule #1).
    expect(ledger[0]?.payload.body).toBeUndefined();
    expect(auditActions(h.writes)).toContain('registration_sequence_leg_sent');
  });

  it('is idempotent per (family, window, leg) under a double cron fire', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    const h = harness({ sequences: [live()] });
    await runRegistrationSequenceCron(db(), h.deps, HEADS_UP_TICK);
    // The same interval, five minutes later: the ladder is still due, the ledger says
    // it already went.
    const second = await runRegistrationSequenceCron(
      db(),
      h.deps,
      new Date(HEADS_UP_TICK.getTime() + 5 * 60_000),
    );
    expect(second).toMatchObject({ sent: 0, deduped: 1 });
    expect(h.transport.sent).toHaveLength(1);
    expect([...h.dedupeKeys]).toEqual(['registration_sequence:fam-1:w-1:heads_up:user-1']);
  });

  /**
   * MEM-10 · the ladder is the one surface whose copy contains an explicit, dated
   * promise, and these three cases are the whole contract: it is opened by the sentence
   * that makes it, never by the one that merely invites, and closed by the message that
   * delivers.
   */
  it('opens the plan promise when the heads-up actually promises one', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    const h = harness({ sequences: [live({ optIn: 'opted_in' })] });

    await runRegistrationSequenceCron(db(), h.deps, HEADS_UP_TICK);

    // Due where "the evening before" stops being possible: the go leg's start, derived
    // from the window's open and GO_LEAD_MINUTES rather than from what the code emitted.
    expect(h.promised).toEqual([
      {
        kind: 'registration_plan',
        summary: 'Richmond Hill Fall 2026 recreation programs: your plan, the evening before.',
        dueAt: new Date(OPEN_AT.getTime() - GO_LEAD_MINUTES * 60_000),
        channelMessageId: 'msg-1',
      },
    ]);
    // The body the family read is the sentence the row is holding Hale to.
    expect(h.transport.bodies()[0]).toContain('plan_promised');
  });

  it('promises nothing to a household it is still asking to approve', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    const h = harness({ sequences: [live({ optIn: 'pending' })] });

    await runRegistrationSequenceCron(db(), h.deps, HEADS_UP_TICK);

    // The same leg, a different sentence: this one invites an approval, in the thread.
    // Recording a debt against it would report a broken promise Hale never made.
    expect(h.transport.bodies()[0]).toContain('offer');
    expect(h.promised).toEqual([]);
  });

  it('closes the plan promise with the battle plan that kept it', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    const h = harness({ sequences: [live()] });

    await runRegistrationSequenceCron(db(), h.deps, BATTLE_PLAN_TICK);

    expect(h.kept).toEqual([{ kind: 'registration_plan', channelMessageId: 'msg-1' }]);
    expect(h.promised).toEqual([]);
  });

  it("closes the coach's registration WATCH with the go leg that kept it (VIL-293)", async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    const h = harness({ sequences: [live()] });

    await runRegistrationSequenceCron(db(), h.deps, GO_TICK);

    // The go leg is the text fifteen minutes before the doors open — the thing the coach
    // actually promised. Not the heads-up, not the battle plan.
    expect(h.kept).toEqual([{ kind: 'registration_watch', channelMessageId: 'msg-1' }]);
  });

  it('refuses a leg whose wire body claims a row that does not exist (VIL-293)', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    const h = harness({ sequences: [live()], unbacked: ['no_registration_watch'] });

    const result = await runRegistrationSequenceCron(db(), h.deps, GO_TICK);

    expect(result).toMatchObject({ sent: 0, refused: 1, failed: 0 });
    expect(h.transport.sent).toEqual([]);
    expect(h.kept).toEqual([]);
  });

  it('withholds the battle plan from a family that has not approved the shortlist', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    const h = harness({ sequences: [live({ optIn: 'pending' })] });
    const result = await runRegistrationSequenceCron(db(), h.deps, BATTLE_PLAN_TICK);
    expect(result.sent).toBe(0);
    expect(h.transport.sent).toHaveLength(0);
  });

  it('says nothing at all to a family that declined the shortlist', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    for (const tick of [HEADS_UP_TICK, BATTLE_PLAN_TICK, GO_TICK]) {
      const h = harness({ sequences: [live({ optIn: 'declined' })] });
      await runRegistrationSequenceCron(db(), h.deps, tick);
      expect(h.transport.sent).toHaveLength(0);
    }
  });

  it('crosses quiet hours for the go leg, which is worthless late', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    // 06:20 Toronto is inside the 21:00-08:00 proactive quiet window.
    const h = harness({ sequences: [live()] });
    const result = await runRegistrationSequenceCron(db(), h.deps, GO_TICK);
    expect(result.sent).toBe(1);
    expect(h.transport.bodies().join('\n')).toContain(
      'https://www.richmondhill.ca/en/things-to-do/Community-Recreation-Guide.aspx',
    );
  });

  it('holds a non-urgent leg inside quiet hours and sends it on the next tick after', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    // 21:30 Toronto on 8 Sept: past the heads-up slot so the leg IS due, and inside
    // quiet hours so it is held. The interval is days wide, so the hold is a deferral
    // rather than a lost message — which is the whole reason legs are intervals.
    const h = harness({ sequences: [live()] });
    const held = await runRegistrationSequenceCron(
      db(),
      h.deps,
      new Date('2026-09-09T01:30:00.000Z'),
    );
    expect(held.held.quiet_hours).toBe(1);
    expect(h.transport.sent).toHaveLength(0);

    const later = await runRegistrationSequenceCron(
      db(),
      h.deps,
      new Date('2026-09-09T14:00:00.000Z'),
    );
    expect(later.sent).toBe(1);
  });

  it('sends nothing to a family that pressed STOP', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    const h = harness({ sequences: [live()], enrolled: false });
    const result = await runRegistrationSequenceCron(db(), h.deps, HEADS_UP_TICK);
    expect(result.held.not_enrolled).toBe(1);
    expect(h.transport.sent).toHaveLength(0);
  });

  it('re-anchors the whole ladder when a municipality MOVES the date', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    // The window that was due to open on 15 Sept now opens on 22 Sept. Nothing is
    // materialized, so the ladder simply recomputes: what was the heads-up tick is
    // now a week too early and nothing is due.
    const moved = live({ window: win({ openAt: new Date('2026-09-22T10:30:00.000Z') }) });
    const h = harness({ sequences: [moved] });
    const result = await runRegistrationSequenceCron(db(), h.deps, HEADS_UP_TICK);
    expect(result.sent).toBe(0);

    const onTime = await runRegistrationSequenceCron(
      db(),
      h.deps,
      new Date('2026-09-15T14:00:00.000Z'),
    );
    expect(onTime.sent).toBe(1);
  });

  it('anchors the whole ladder on the RESIDENT date for a resident family', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    // Richmond Hill opens to residents a week early. L4B resolves to Richmond Hill
    // alone, so this family registers on the 8th — anchoring the ladder on the general
    // date would send them the go leg a week after they could have registered.
    const resident = live({
      areaCoarse: 'L4B',
      window: win({
        residentOpenAt: new Date('2026-09-08T10:30:00.000Z'),
        residentPriorityDays: 7,
      }),
    });
    const h = harness({ sequences: [resident] });

    // 06:20 Toronto on the 8th: the go leg for the RESIDENT date.
    const result = await runRegistrationSequenceCron(
      db(),
      h.deps,
      new Date('2026-09-08T10:20:00.000Z'),
    );
    expect(result.sent).toBe(1);
    expect([...h.dedupeKeys]).toEqual(['registration_sequence:fam-1:w-1:go:user-1']);
  });

  it('anchors on the general date for a family whose FSA is not that town', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    // L3P is Markham, not Richmond Hill: no head start, so nothing is due on the 8th.
    const nonResident = live({
      areaCoarse: 'L3P',
      window: win({
        residentOpenAt: new Date('2026-09-08T10:30:00.000Z'),
        residentPriorityDays: 7,
      }),
    });
    const h = harness({ sequences: [nonResident] });
    const result = await runRegistrationSequenceCron(
      db(),
      h.deps,
      new Date('2026-09-08T10:20:00.000Z'),
    );
    expect(result.sent).toBe(0);
  });

  it('asks the check-in question four hours after the open', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    const h = harness({ sequences: [live()] });
    await runRegistrationSequenceCron(db(), h.deps, new Date('2026-09-15T14:30:00.000Z'));
    expect(h.notes).toEqual([expect.objectContaining({ kind: 'check_in_ask' })]);
    expect(h.transport.bodies()[0]).toBe('composed note check_in_ask');
  });

  it('sends nothing and spends no dedupe key when a leg note is unwritten (VIL-543)', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    const h = harness({ sequences: [live()], writeNote: async () => null });
    const result = await runRegistrationSequenceCron(
      db(),
      h.deps,
      new Date('2026-09-15T14:30:00.000Z'),
    );
    expect(result.sent).toBe(0);
    expect(h.transport.bodies()).toEqual([]);
    expect([...h.dedupeKeys]).toEqual([]);
    expect(auditActions(h.writes)).toEqual(['registration_leg_unwritten']);
  });

  it('runs the waitlist guards off the parent’s reported clock', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    const waitlisted = live({
      outcome: 'waitlisted',
      waitlistPosition: 15,
      waitlistStartedAt: new Date('2026-09-15T15:00:00.000Z'),
    });
    const h = harness({ sequences: [waitlisted] });
    // Half of Richmond Hill's 36h from 11:00 on the 15th is 05:00 on the 16th — inside
    // quiet hours, so it defers; 10:00 local is the first tick that may send.
    const result = await runRegistrationSequenceCron(
      db(),
      h.deps,
      new Date('2026-09-16T14:00:00.000Z'),
    );
    expect(result.sent).toBe(1);
    // 36h from 11:00 on the 15th runs out at 23:00 on the 16th, Toronto time.
    expect(h.notes[0]).toMatchObject({
      kind: 'waitlist_halfway',
      responseHours: 36,
      clockFrom: { date: 'Tuesday, September 15, 2026', time: '11:00 a.m.' },
      deadline: { date: 'Wednesday, September 16, 2026', time: '11:00 p.m.' },
    });
    expect([...h.dedupeKeys]).toEqual(['registration_sequence:fam-1:w-1:waitlist_half:user-1']);
  });

  it('is quiet on a tick where no leg is due — the common case', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    const h = harness({ sequences: [live()] });
    const result = await runRegistrationSequenceCron(
      db(),
      h.deps,
      new Date('2026-09-01T14:00:00.000Z'),
    );
    expect(result).toMatchObject({ sent: 0, quiet: 1 });
    expect(h.writes).toEqual([]);
  });

  it('wires the shared outbound transport into the default deps (VIL-260)', async () => {
    // VIL-262 made the dep non-nullable, so "a transport is wired" is now a type-level
    // fact. What is still worth asserting is WHICH one: the REAL outbound leg, which
    // refuses by naming its missing credentials rather than silently reporting a leg
    // nobody sent.
    const { transport, threadMessage } = defaultSequenceRunDeps();
    // And WHICH threader: a port declared but wired to a stub is the same silent
    // no-op the non-nullable type was meant to make unexpressible.
    expect(threadMessage).toBe(threadProactiveMessage);
    vi.stubEnv('LINQ_API_KEY', '');
    vi.stubEnv('LINQ_FROM_E164', '');
    await expect(
      transport.send({ to: '+14165550100', body: 'never leaves: no credentials' }),
    ).rejects.toThrow(/not_configured/);
  });

  it('writes the ledger row and the audit row for the leg it sent', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    const h = harness({ sequences: [live()] });
    const result = await runRegistrationSequenceCron(db(), h.deps, HEADS_UP_TICK);

    expect(result.sent).toBe(1);
    expect(h.transport.sent).toHaveLength(1);
    const ledger = h.writes.filter((w) => w.table === schema.channelMessages);
    expect(ledger).toHaveLength(1);
    expect(ledger[0]?.payload).toMatchObject({
      channel: 'sms',
      category: 'registration_sequence',
      status: 'queued',
      templateKey: 'registration_sequence:heads_up',
      dedupeKey: 'registration_sequence:fam-1:w-1:heads_up:user-1',
    });
    expect(
      h.writes.filter((w) => w.table === schema.auditLog).map((w) => String(w.payload.actionTaken)),
    ).toContain('registration_sequence_leg_sent');
  });

  it('lets one family’s bad data fail without silencing the next family', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    const h = harness({
      sequences: [live(), live({ sequenceId: 'seq-2', familyId: 'fam-2', parentUserId: 'user-2' })],
    });
    const boom: SequenceRunDeps = {
      ...h.deps,
      resolveSendablePhone: async (_db, parentUserId) => {
        if (parentUserId === 'user-1') throw new Error('bad row');
        return '+14165550101';
      },
    };
    const result = await runRegistrationSequenceCron(db(), boom, HEADS_UP_TICK);
    expect(result.failed).toBe(1);
    expect(result.sent).toBe(1);
  });
});

/**
 * VIL-262 — the reader this sweep sends through carries the whole predicate.
 *
 * There were two readers that resolved a parent's number, and the weaker one (no
 * `verified_at IS NOT NULL`) was the one this sweep used. Nothing went wrong only
 * because the gate's enrolment check happened to run BEFORE it — correctness that
 * lives in the call order is correctness one refactor away from being gone.
 *
 * So these cases delete the ordering protection on purpose: the gate is told the
 * parent is enrolled and consenting, which is the state a stale or reordered check
 * would produce, and the reader must still refuse. This class is the one with the
 * quiet-hours exemption, so a leg reaching a revoked number would arrive at 6am.
 */
describe('runRegistrationSequenceCron — the send-side reader (VIL-262)', () => {
  const KEY = Buffer.alloc(32, 7).toString('base64');

  /** Just enough of a Drizzle handle for the reader's one indexed read — and it hands
   * the row back REGARDLESS of the predicate, so what refuses below is the reader's
   * own check on the columns, not a WHERE clause a fake cannot execute. */
  function channelDb(row: Record<string, unknown>) {
    return {
      select: () => ({ from: () => ({ where: () => ({ limit: async () => [row] }) }) }),
    } as never;
  }

  it.each([
    ['unverified', { verifiedAt: null, revokedAt: null }],
    ['revoked — the parent texted STOP', { verifiedAt: HEADS_UP_TICK, revokedAt: HEADS_UP_TICK }],
  ])('texts nothing to a %s channel, with the gate saying enrolled', async (_label, state) => {
    vi.stubEnv('F14_ENABLED', 'true');
    vi.stubEnv('APP_ENCRYPTION_KEY', KEY);
    const h = harness({ sequences: [live()], enrolled: true, consented: true });
    const { resolveSendablePhone } = defaultSequenceRunDeps();

    const result = await runRegistrationSequenceCron(
      channelDb({ phoneE164Encrypted: encryptString('+14165550100'), ...state }),
      { ...h.deps, resolveSendablePhone },
      HEADS_UP_TICK,
    );

    expect(h.transport.sent).toEqual([]);
    expect(result.sent).toBe(0);
    // Loudly, not quietly: no number for a parent the gate cleared is a contradiction,
    // and a swept-under skip would read as a sequence with no leg due.
    expect(result.failed).toBe(1);
  });
});

/**
 * VIL-338 · the bound course — the half of the ladder that reads a page at send time.
 *
 * Everything below turns on one decision: for a household that pasted a course link,
 * the COURSE PAGE is the system of record and the M1 window row is a hand-read of a
 * seasonal info page. So the ladder anchors on `course_opens_at`, re-reads the page at
 * the two legs that speak about the course, and every failure of that read has its own
 * true sentence rather than a suppression. The templated legs for a municipality with
 * no readable portal stay byte-identical. The evening text is composed from facts.
 */
const MARKHAM_COURSE =
  'https://cityofmarkham.perfectmind.com/Clients/BookMe4LandingPages/CoursesLandingPage?widgetId=bfd08479-60d6-43d9-b586-5b4c8305a003&courseId=961140fe-0866-460f-9973-7c42cbe0a928';
const MARKHAM_COURSE_ID = '961140fe-0866-460f-9973-7c42cbe0a928';
/** The sign-in-and-return link Hale rebuilds from the stored URL — what the go leg taps. */
const MARKHAM_SIGN_IN = `https://cityofmarkham.perfectmind.com/Clients/MemberRegistration/MemberSignIn?returnUrl=${encodeURIComponent(MARKHAM_COURSE)}`;

/** A PerfectMind course page's real shape: the record lives in a `var eventInfo` object
 * literal inside a <script> block, which is why the ladder reads BYTES and not text. */
function coursePage(overrides: Record<string, unknown> = {}): string {
  const model = {
    EventId: MARKHAM_COURSE_ID,
    IsFull: false,
    SpotsLeft: 6,
    MaximumCapacity: 12,
    IsRegistrationClosed: false,
    IsFutureRegistration: true,
    OnlineRegistration: true,
    CanNotBook: true,
    IsWaitListAvailable: false,
    WaitListSpotsLeft: 0,
    EventName: 'LEGO Builders',
    CourseId: '344301',
    StartDay: 'Sat',
    StartTime: '9:00 AM',
    StartDateValue: '2026-09-26T09:00',
    // 06:30 Toronto on 15 Sept — the same instant as OPEN_AT, so a page that agrees
    // with the anchor is the DEFAULT and every drift below is a named override.
    PublicRegistrationStartDateValue: '2026-09-15T06:30',
    ...overrides,
  };
  return `<html><body><script>\r\n  var eventInfo = $.extend(true, {}, {\r\n    BackAction: { Url: '/Clients/BookMe4' }\r\n  }, ${JSON.stringify(model)});\r\n</script></body></html>`;
}

/** A 200 body that is not a course: the signed BookMe4 error page an unknown but
 * well-formed courseId is answered with. */
const COURSE_GONE_PAGE =
  '<html><head><title>BookMe4 Error Page</title></head><body>The page was not found.</body></html>';

/** Markham's window — the one municipality in these tests with a readable portal. */
function markhamWindow(overrides: Partial<RegistrationWindow> = {}): RegistrationWindow {
  return win({ municipality: 'markham', ...overrides });
}

/** A live sequence with a course bound: the URL and the page's own clock, which is
 * what the CHECK constraint makes inseparable. */
function bound(overrides: Partial<LiveSequence> = {}): LiveSequence {
  return live({
    areaCoarse: 'L3R',
    window: markhamWindow(),
    courseUrl: MARKHAM_COURSE,
    courseOpensAt: OPEN_AT,
    ...overrides,
  });
}

function auditAfter(writes: Harness['writes'], actionTaken: string): Record<string, unknown> {
  const row = writes.find(
    (w) => w.table === schema.auditLog && w.payload.actionTaken === actionTaken,
  );
  if (!row) throw new Error(`no ${actionTaken} audit row`);
  return row.payload.after as Record<string, unknown>;
}

describe('VIL-338 · the bound course is read at send time', () => {
  it('composes the go leg from THIS tick and carries the portal’s own sign-in link', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    const pages: string[] = [];
    const h = harness({
      sequences: [bound({ readinessReady: true })],
      fetchBody: async (url) => {
        pages.push(url);
        return coursePage();
      },
    });

    const result = await runRegistrationSequenceCron(db(), h.deps, GO_TICK);

    expect(result).toMatchObject({ sent: 1, read: 1, readSkipped: 0 });
    expect(result.prep.prepared).toBe(1);
    // The page it read is the stored sanitized URL and nothing else went to the network.
    expect(pages).toEqual([MARKHAM_COURSE]);
    const body = h.transport.bodies().join('\n');
    expect(body).toContain(MARKHAM_SIGN_IN);
    expect(h.composedMorning).toMatchObject([
      { situation: 'opens', setup: 'told_done', link: MARKHAM_SIGN_IN },
    ]);
    // The flagship text is still what closes the coach's own watch promise.
    expect(h.kept).toEqual([{ kind: 'registration_watch', channelMessageId: 'msg-1' }]);
    // The provenance the founder reads the morning back from — never the body (rule #1).
    expect(auditAfter(h.writes, 'registration_sequence_leg_sent')).toMatchObject({
      leg: 'go',
      prep: 'prepared',
      driftMinutes: 0,
    });
  });

  it('reads nothing for a portal household with no course bound, and says today’s sentence', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    const h = harness({
      sequences: [live({ areaCoarse: 'L3R', window: markhamWindow() })],
      fetchBody: async () => {
        throw new Error('a household with no bound course must never be read for');
      },
    });

    const result = await runRegistrationSequenceCron(db(), h.deps, GO_TICK);

    expect(result).toMatchObject({ sent: 1, read: 0, failed: 0 });
    const body = h.transport.bodies().join('\n');
    expect(body).toContain(win().sourceUrl);
    expect(body).not.toContain('MemberSignIn');
    // The one thing a portal household has that the other thirteen do not.
    expect(h.composedMorning).toMatchObject([{ situation: 'opens', setup: 'not_told' }]);
    // And the trail says WHICH kind of morning this was. A Markham household with
    // nothing bound is a household that could paste a link tomorrow; a Richmond Hill one
    // never can, and a founder reading the two rows has to be able to tell them apart.
    // Kills omitting `prep` on the leg that had a portal and no course to read.
    expect(result.prep.unbound).toBe(1);
    expect(auditAfter(h.writes, 'registration_sequence_leg_sent')).toMatchObject({
      leg: 'go',
      prep: 'unbound',
    });

    // The positive control the assertion above needs: the thirteen towns with no
    // readable portal write the row they always wrote. Kills stamping every unbound leg
    // `unbound`, which would say a town with no portal at all was one paste away from one.
    const town = harness({ sequences: [live()] });
    await runRegistrationSequenceCron(db(), town.deps, GO_TICK);
    expect(auditAfter(town.writes, 'registration_sequence_leg_sent')).not.toHaveProperty('prep');
  });

  it('composes the heads-up and the evening text from municipal facts', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    // Richmond Hill has no registry portal, so nothing below can reach the network.
    // VIL-488 · the heads-up is the composer's too, from facts — never a sentence
    // this file owns.
    const captured: Record<string, string> = {
      heads_up:
        'composed heads-up Richmond Hill Fall 2026 recreation programs for Maya plan_promised',
    };
    for (const [leg, tick] of [['heads_up', HEADS_UP_TICK]] as const) {
      const h = harness({
        sequences: [live()],
        fetchBody: async () => {
          throw new Error('a non-portal municipality must never reach the network');
        },
      });
      const result = await runRegistrationSequenceCron(db(), h.deps, tick);
      expect(result).toMatchObject({ sent: 1, read: 0, unwritten: 0 });
      expect(h.threaded[0]?.body).toBe(captured[leg]);
      expect(h.composed).toEqual([]);
    }

    // VIL-484 · the go leg is composed too: municipal facts, no fixed sentence.
    const morning = harness({ sequences: [live()] });
    expect(await runRegistrationSequenceCron(db(), morning.deps, GO_TICK)).toMatchObject({
      sent: 1,
      read: 0,
    });
    expect(morning.composedMorning).toMatchObject([
      { situation: 'opens', portal: null, setup: null, had: '6:30 a.m.', link: win().sourceUrl },
    ]);

    const evening = harness({
      sequences: [live()],
      fetchBody: async () => {
        throw new Error('a non-portal municipality must never reach the network');
      },
    });
    const result = await runRegistrationSequenceCron(db(), evening.deps, BATTLE_PLAN_TICK);
    expect(result).toMatchObject({ sent: 1, read: 0, unwritten: 0 });
    expect(evening.threaded[0]?.body).toBe('composed evening municipal');
    expect(evening.composed).toMatchObject([
      {
        language: 'en',
        situation: 'municipal',
        who: 'Maya',
        opensAt: '6:30 a.m.',
        link: win().sourceUrl,
        portal: null,
        setup: null,
        courseName: null,
        ageBand: null,
        children: 1,
        window: 'Richmond Hill Fall 2026 recreation programs',
      },
    ]);
  });

  it('sends nothing and spends no dedupe key when the evening text is unwritten', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    const h = harness({
      sequences: [bound()],
      fetchBody: async () => coursePage(),
      composeEvening: async () => null,
    });
    const result = await runRegistrationSequenceCron(db(), h.deps, BATTLE_PLAN_TICK);
    expect(result).toMatchObject({ sent: 0, unwritten: 1, failed: 0 });
    expect(result.prep.prepared).toBe(1);
    expect([...h.dedupeKeys]).toEqual([]);
    expect(h.transport.bodies()).toEqual([]);
    expect(h.writes.some((w) => w.payload.actionTaken === 'registration_sequence_leg_sent')).toBe(
      false,
    );
    const row = h.writes.find((w) => w.payload.actionTaken === 'registration_evening_unwritten');
    expect(row?.payload).toMatchObject({
      actionTaken: 'registration_evening_unwritten',
      targetTable: 'registration_sequences',
      targetId: 'seq-1',
      after: { leg: 'battle_plan', windowId: 'w-1', outcome: 'registration_evening_unwritten' },
    });

    const noClient = harness({
      sequences: [live()],
      client: null,
      fetchBody: async () => {
        throw new Error('a non-portal municipality must never reach the network');
      },
    });
    const quiet = await runRegistrationSequenceCron(db(), noClient.deps, BATTLE_PLAN_TICK);
    expect(quiet).toMatchObject({ sent: 0, unwritten: 1, read: 0 });
    expect(noClient.composed).toEqual([]);
    expect([...noClient.dedupeKeys]).toEqual([]);
  });

  it('anchors the whole ladder on the page’s clock, not the M1 row’s', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    // The Thornhill shape: the M1 row carries Markham's RESIDENT morning and this
    // household opens on the public one, a day later. Anchoring on the row would fire
    // the flagship text twenty-four hours early, on a morning nobody can register on.
    const nextDay = new Date(OPEN_AT.getTime() + 86_400_000);
    const sequence = bound({ courseOpensAt: nextDay });

    const early = harness({ sequences: [sequence], fetchBody: async () => coursePage() });
    const earlyResult = await runRegistrationSequenceCron(db(), early.deps, GO_TICK);
    // The M1 row's own morning is not this ladder's any more: at 06:20 on the 15th this
    // household is still a day from the bound open, so nothing is read, nothing is sent
    // and the go key is untouched. Anchor on the row instead and the flagship text goes
    // out twenty-four hours early, on a morning nobody can register on.
    expect(earlyResult).toMatchObject({ sent: 0, read: 0 });
    expect([...early.dedupeKeys]).toEqual([]);

    const onTime = harness({
      sequences: [sequence],
      fetchBody: async () => coursePage({ PublicRegistrationStartDateValue: '2026-09-16T06:30' }),
    });
    const result = await runRegistrationSequenceCron(
      db(),
      onTime.deps,
      new Date(GO_TICK.getTime() + 86_400_000),
    );
    expect(result.sent).toBe(1);
    expect(onTime.transport.bodies().join('\n')).toContain(MARKHAM_SIGN_IN);
  });

  it('refreshes the anchor at the battle plan, once, under a guard', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    // The page moved itself an hour later on the same morning. The plan prints the new
    // time and the go leg fires on it — so the anchor has to MOVE, and it moves through
    // the guarded UPDATE rather than by re-reading at every one of 288 daily ticks.
    const h = harness({
      sequences: [bound()],
      fetchBody: async () => coursePage({ PublicRegistrationStartDateValue: '2026-09-15T07:30' }),
    });

    const result = await runRegistrationSequenceCron(db(), h.deps, BATTLE_PLAN_TICK);

    expect(result).toMatchObject({ sent: 1 });
    expect(result.prep).toMatchObject({ window_moved: 1, anchor_moved: 1 });
    // The URL travels with the clock: the row is only moved where it still holds the
    // page this reading came from. Kills refreshing on the id alone, which would write
    // an old page's moved clock over a link the parent pasted during the read.
    expect(h.anchors).toEqual([
      {
        sequenceId: 'seq-1',
        courseUrl: MARKHAM_COURSE,
        courseOpensAt: new Date('2026-09-15T11:30:00.000Z'),
      },
    ]);
    expect(h.composed).toMatchObject([
      {
        situation: 'course',
        opensAt: '7:30 a.m.',
        link: MARKHAM_COURSE,
        courseName: 'LEGO Builders',
      },
    ]);
    expect(h.threaded[0]?.body).toBe('composed evening course');
    expect(auditAfter(h.writes, 'registration_sequence_leg_sent')).toMatchObject({
      prep: 'window_moved',
      driftMinutes: 60,
      anchorMovedMinutes: 60,
    });
  });

  it('keeps the coach’s watch with the battle plan when the doors are already open', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    // `late_by_drift` moves the anchor into the PAST, so no go leg will ever fire under
    // that key — this plan, which carried the sign-in link, IS the text before the doors
    // open. Leaving the promise open would report a debt Hale had already paid, and
    // nothing later could close it.
    const h = harness({
      sequences: [bound()],
      fetchBody: async () => coursePage({ PublicRegistrationStartDateValue: '2026-09-14T06:30' }),
    });

    const result = await runRegistrationSequenceCron(db(), h.deps, BATTLE_PLAN_TICK);

    expect(result.prep.late_by_drift).toBe(1);
    expect(h.anchors).toEqual([
      {
        sequenceId: 'seq-1',
        courseUrl: MARKHAM_COURSE,
        courseOpensAt: new Date('2026-09-14T10:30:00.000Z'),
      },
    ]);
    // It still keeps the evening-before plan it always kept, AND the watch.
    expect(h.kept).toEqual([
      { kind: 'registration_plan', channelMessageId: 'msg-1' },
      { kind: 'registration_watch', channelMessageId: 'msg-1' },
    ]);

    // The positive control: an ordinary battle plan closes the PLAN promise and leaves
    // the watch open for the go leg that will actually keep it.
    const ordinary = harness({ sequences: [bound()], fetchBody: async () => coursePage() });
    await runRegistrationSequenceCron(db(), ordinary.deps, BATTLE_PLAN_TICK);
    expect(ordinary.kept).toEqual([{ kind: 'registration_plan', channelMessageId: 'msg-1' }]);
  });

  it('writes anchorMovedMinutes only where the guard actually moved a row', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    // The guard is what makes a double tick a no-op, and the audit row has to say the
    // same thing: a receipt reading "the morning moved 60 minutes" against a row nothing
    // moved is a receipt for something that did not happen.
    const h = harness({
      sequences: [bound()],
      fetchBody: async () => coursePage({ PublicRegistrationStartDateValue: '2026-09-15T07:30' }),
    });
    const deps = { ...h.deps, refreshCourseAnchor: async () => false };

    const result = await runRegistrationSequenceCron(db(), deps, BATTLE_PLAN_TICK);

    expect(result.prep).toMatchObject({ window_moved: 1, anchor_moved: 0 });
    expect(auditAfter(h.writes, 'registration_sequence_leg_sent')).toMatchObject({
      prep: 'window_moved',
      driftMinutes: 60,
      anchorMovedMinutes: null,
    });
  });

  it('leaves the anchor alone at the go leg, whose key is already spent', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    // The morning of, the disagreement rides the audit row and the sentence names both
    // instants. Moving the anchor here would move an interval the leg has already fired
    // in, which no later tick can undo.
    const h = harness({
      sequences: [bound()],
      fetchBody: async () => coursePage({ PublicRegistrationStartDateValue: '2026-09-15T07:30' }),
    });

    const result = await runRegistrationSequenceCron(db(), h.deps, GO_TICK);

    expect(result.prep.window_moved).toBe(1);
    expect(result.prep.anchor_moved).toBe(0);
    expect(h.anchors).toEqual([]);
    expect(h.composedMorning).toMatchObject([{ situation: 'moved', had: '6:30 a.m.' }]);
    expect(h.transport.bodies()[0]).toContain('composed morning moved');
  });

  it('names every degraded reading with its own true sentence', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    const cases: Array<[string, () => Promise<string>, string]> = [
      [
        'page_unreadable',
        async () => {
          throw new Error('HTTP 503');
        },
        'composed morning page_unreadable',
      ],
      ['course_gone', async () => COURSE_GONE_PAGE, 'composed morning course_gone'],
      [
        'registration_closed',
        async () =>
          coursePage({
            IsRegistrationClosed: true,
            PublicRegistrationStartDateValue: '2026-09-15T06:00',
          }),
        'composed morning registration_closed',
      ],
      [
        'late_by_drift',
        async () => coursePage({ PublicRegistrationStartDateValue: '2026-09-15T05:00' }),
        'composed morning already_open',
      ],
      [
        'age_ineligible',
        async () => coursePage({ MinAge: 9, MaxAge: 12, AgeRestrictions: '9 to 12 y 11m' }),
        'composed morning age_ineligible',
      ],
    ];

    for (const [fate, fetchBody, sentence] of cases) {
      const h = harness({ sequences: [bound()], fetchBody });
      const result = await runRegistrationSequenceCron(db(), h.deps, GO_TICK);

      expect(result).toMatchObject({ sent: 1, failed: 0 });
      expect(result.prep[fate as keyof typeof result.prep]).toBe(1);
      expect(h.transport.bodies()[0]).toContain(sentence);
      // Every branch still keeps the coach's promise: the parent was texted before the
      // doors opened, which is the whole of what was promised.
      expect(h.kept).toEqual([{ kind: 'registration_watch', channelMessageId: 'msg-1' }]);
    }
  });

  it('never lets a failed read cost the family the leg, and never defers', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    // A throw escaping into runLegForSequence's catch would count the family `failed`
    // and send nothing — on the one message this whole feature exists for.
    const h = harness({
      sequences: [bound()],
      fetchBody: async () => {
        throw new Error('socket hang up');
      },
    });

    const result = await runRegistrationSequenceCron(db(), h.deps, GO_TICK);

    expect(result).toMatchObject({ sent: 1, failed: 0, read: 1 });
    expect(result.prep.page_unreadable).toBe(1);
    // The link is never withheld because Hale had a bad fetch.
    expect(h.transport.bodies().join('\n')).toContain(MARKHAM_SIGN_IN);
    expect([...h.dedupeKeys]).toEqual(['registration_sequence:fam-1:w-1:go:user-1']);
  });

  it('never lets a failed read cost the BATTLE PLAN either, and moves no anchor on one', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    // The no-throw property is leg-agnostic in the reader, and the battle plan is the
    // leg that also WRITES: a read that ends in a throw must still send the evening
    // plan, and must not reach the guarded UPDATE with nothing to move it to. Kills
    // scoping the reader's catch to the go leg, and kills refreshing the anchor off a
    // verdict that never got a clock.
    const h = harness({
      sequences: [bound()],
      fetchBody: async () => {
        throw new Error('ETIMEDOUT');
      },
    });

    const result = await runRegistrationSequenceCron(db(), h.deps, BATTLE_PLAN_TICK);

    expect(result).toMatchObject({ sent: 1, failed: 0, read: 1 });
    expect(result.prep).toMatchObject({ page_unreadable: 1, anchor_moved: 0 });
    expect(h.anchors).toEqual([]);
    expect(h.composed).toMatchObject([
      {
        situation: 'page_unreadable',
        courseName: null,
        ageBand: null,
        link: MARKHAM_COURSE,
      },
    ]);
    expect(h.threaded[0]?.body).toBe('composed evening page_unreadable');
    expect([...h.dedupeKeys]).toEqual(['registration_sequence:fam-1:w-1:battle_plan:user-1']);
  });

  it('names the host of a page it could not read, never the class behind it', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    // Rule #1. The courseId in that URL names the exact class one household is signing
    // a child up for, and this log line is the only place in the feature where a stored
    // page value leaves the process — on the path a slow municipal server takes every
    // morning. Kills logging the URL itself, and kills logging the ERROR, whose message
    // is where the URL actually travels.
    const lines: unknown[][] = [];
    const errorSpy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      lines.push(args);
    });
    try {
      const h = harness({
        sequences: [bound()],
        fetchBody: async (url) => {
          // The message the REAL primitive throws (verify-sweep.ts) — the URL is IN it.
          throw new Error(`page fetch ${url} → HTTP 503`);
        },
      });

      await runRegistrationSequenceCron(db(), h.deps, GO_TICK);

      const line = lines.find((args) => String(args[1]).includes('course page read failed'));
      expect(line?.[0]).toMatchObject({ host: 'cityofmarkham.perfectmind.com' });
      // `inspect`, not `JSON.stringify`: an Error serializes to `{}` through JSON, so a
      // stringify assertion here passes with the whole URL sitting in the payload — the
      // shape the runtime's own console formatter prints in full.
      expect(inspect(line?.[0], { depth: 5 })).not.toContain(MARKHAM_COURSE_ID);
      expect(inspect(line?.[0], { depth: 5 })).not.toContain('perfectmind.com/Clients');
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('costs one GET when two households are waiting on the same course', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    let gets = 0;
    const h = harness({
      sequences: [
        bound(),
        bound({ sequenceId: 'seq-2', familyId: 'fam-2', parentUserId: 'user-2' }),
      ],
      fetchBody: async () => {
        gets += 1;
        return coursePage();
      },
    });
    vi.stubEnv('F14_FAMILY_ALLOWLIST', 'fam-1,fam-2');

    const result = await runRegistrationSequenceCron(db(), h.deps, GO_TICK);

    expect(result).toMatchObject({ sent: 2, read: 1 });
    expect(gets).toBe(1);
  });

  it('spends its wall budget once and says so, while every family is still texted', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    // The bound leg's read is bounded by WALL TIME, not by a count: phase B is serial
    // and the go interval is fifteen minutes wide. Past the budget the leg still sends —
    // with the page_unreadable sentence and the deep link, which is strictly better than
    // a family that hears nothing because five other families' pages were slow.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(GO_TICK);
      const sequences = Array.from({ length: 3 }, (_unused, index) =>
        bound({
          sequenceId: `seq-${index}`,
          familyId: `fam-${index}`,
          parentUserId: `user-${index}`,
          // A distinct page each, so the run's cache cannot collapse them — the
          // widget, never the course id, which the read checks the page's own EventId
          // against.
          courseUrl: MARKHAM_COURSE.replace('widgetId=bfd08479', `widgetId=bfd0847${index}`),
        }),
      );
      const h = harness({
        sequences,
        fetchBody: async () => {
          vi.setSystemTime(new Date(Date.now() + 31_000));
          return coursePage();
        },
      });
      vi.stubEnv('F14_FAMILY_ALLOWLIST', 'fam-0,fam-1,fam-2');

      const result = await runRegistrationSequenceCron(db(), h.deps, GO_TICK);

      expect(result).toMatchObject({ sent: 3, read: 2, readSkipped: 1 });
      expect(result.prep.page_unreadable).toBe(1);
      // Each morning leaves as the sentence and the link.
      expect(h.transport.sent).toHaveLength(6);
    } finally {
      vi.useRealTimers();
    }
  });

  it('still texts a bound household whose children no longer fit the M1 band', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    // The parent picked THIS course and Hale read THIS page; the M1 band is a hand-read
    // of a season info page and has nothing to say about it. Silence here would be the
    // ladder losing the morning to reference data — so the leg goes, and the fact that
    // no band admits anybody is counted by its own name rather than as "nothing due".
    const h = harness({
      sequences: [bound()],
      children: [{ id: 'child-1', name: 'Ada', dateOfBirth: '2012-05-01', dobPrecision: 'exact' }],
      fetchBody: async () => coursePage(),
    });

    const result = await runRegistrationSequenceCron(db(), h.deps, GO_TICK);

    expect(result).toMatchObject({ sent: 1, noFit: 1, quiet: 0 });
    expect(h.transport.bodies().join('\n')).toContain(MARKHAM_SIGN_IN);
    expect(h.kept).toEqual([{ kind: 'registration_watch', channelMessageId: 'msg-1' }]);
  });

  it('still says nothing about an UNBOUND window no child fits any more', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    // The positive control for the case above: with no course bound there is no page to
    // speak from, and the M1 band is all Hale has — so silence is still the honest answer.
    const h = harness({
      sequences: [live()],
      children: [{ id: 'child-1', name: 'Ada', dateOfBirth: '2012-05-01', dobPrecision: 'exact' }],
    });

    const result = await runRegistrationSequenceCron(db(), h.deps, GO_TICK);

    expect(result).toMatchObject({ sent: 0, quiet: 1, noFit: 0 });
  });

  it('still asks a bound no-fit household how it went, and still guards its waitlist', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    // The same birthday that crossed the band ceiling before the morning is still across
    // it after. A household that got the go text is owed the question that follows it,
    // and the two legs after the morning never named who the window fits: "How did X go?"
    // and a clock the parent's own message started. Kills scoping the bound exemption to
    // the two legs that read the page, which leaves this ladder ending mid-sentence.
    const aged: SequenceChild[] = [
      { id: 'child-1', name: 'Ada', dateOfBirth: '2012-05-01', dobPrecision: 'exact' },
    ];

    const checkIn = harness({ sequences: [bound()], children: aged });
    const checkInResult = await runRegistrationSequenceCron(
      db(),
      checkIn.deps,
      new Date('2026-09-15T14:30:00.000Z'),
    );
    expect(checkInResult).toMatchObject({ sent: 1, noFit: 1, quiet: 0, read: 0 });
    expect(checkIn.notes[0]).toMatchObject({ kind: 'check_in_ask' });

    const guard = harness({
      sequences: [
        bound({
          outcome: 'waitlisted',
          waitlistPosition: 15,
          waitlistStartedAt: new Date('2026-09-15T15:00:00.000Z'),
        }),
      ],
      children: aged,
    });
    const guardResult = await runRegistrationSequenceCron(
      db(),
      guard.deps,
      new Date('2026-09-16T14:00:00.000Z'),
    );
    expect(guardResult).toMatchObject({ sent: 1, noFit: 1 });
    expect(guard.notes[0]).toMatchObject({ kind: 'waitlist_halfway', responseHours: 36 });

    // The other half of the rule, and the positive control for both: the two legs that
    // DO name who fits stay quiet for this household, bound or not — a heads-up "for
    // Ada" about a band Ada has aged out of is the sentence the silence exists for.
    const headsUp = harness({ sequences: [bound()], children: aged });
    const headsUpResult = await runRegistrationSequenceCron(db(), headsUp.deps, HEADS_UP_TICK);
    expect(headsUpResult).toMatchObject({ sent: 0, quiet: 1, noFit: 0 });
  });

  it('sends the readiness checklist to an approved portal household, and only there', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    // 10:00 Toronto on 12 Sept — three days out, inside the readiness interval.
    const READINESS_TICK = new Date('2026-09-12T14:00:00.000Z');
    const portal = harness({ sequences: [live({ areaCoarse: 'L3R', window: markhamWindow() })] });
    const portalResult = await runRegistrationSequenceCron(db(), portal.deps, READINESS_TICK);

    expect(portalResult.sent).toBe(1);
    expect(portal.notes[0]).toMatchObject({
      kind: 'readiness_checklist',
      account: 'a Markham portal account',
    });
    expect([...portal.dedupeKeys]).toEqual(['registration_sequence:fam-1:w-1:readiness:user-1']);

    // Richmond Hill sits in the same hours and still reads the heads-up, whose key was
    // spent days ago — every tick in the old tail is `deduped`, exactly as today.
    const town = harness({ sequences: [live()] });
    const townResult = await runRegistrationSequenceCron(db(), town.deps, READINESS_TICK);
    expect(townResult.sent).toBe(1);
    expect(town.transport.bodies()[0]).toContain('composed heads-up');
    expect([...town.dedupeKeys]).toEqual(['registration_sequence:fam-1:w-1:heads_up:user-1']);
  });

  it('wires the real page fetcher into the default deps (rule #11)', async () => {
    // The read is an EFFECT, and WHICH one matters: the bare GET with no User-Agent
    // (the measured Akamai 403) and `redirect: 'error'` (a Queue-it hop is a failure,
    // not a page). A dep declared and wired to something friendlier would send the
    // sentence "I read the page" about bytes from an origin nobody approved.
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(coursePage(), { status: 200 }));
    try {
      const { fetchBody } = defaultSequenceRunDeps();
      await fetchBody(MARKHAM_COURSE);
      expect(fetchSpy).toHaveBeenCalledWith(
        MARKHAM_COURSE,
        expect.objectContaining({
          redirect: 'error',
          headers: { Accept: 'text/html,application/xhtml+xml' },
        }),
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

/**
 * VIL-347 used to skip the go leg at 23:45, because a date-only row is stored as local
 * midnight and the old go was fifteen minutes before that. The morning reminder now
 * fires at 08:00, when quiet hours end. 23:45 is not a send.
 */
describe('a town that published a date and no hour (VIL-347)', () => {
  /** Oakville's non-resident open as the row stores it: 2026-08-25, 00:00 Toronto. */
  const START_OF_DAY = new Date('2026-08-25T04:00:00.000Z');
  /** The same morning with the hour the Town actually prints for residents, 7 a.m. */
  const SEVEN_AM = new Date('2026-08-25T11:00:00.000Z');
  /** A two-parent household throughout: the window is unreadable for the HOUSEHOLD, so
   * the decision has to be made once, above the fan-out, rather than once per number. */
  const BOTH_PARENTS: FamilyTextRecipient[] = [
    { parentUserId: 'user-1', timeZone: TZ, role: 'primary_parent' },
    { parentUserId: 'user-2', timeZone: TZ, role: 'co_parent' },
  ];
  const NUMBERS = { 'user-1': '+14165550100', 'user-2': '+16475550199' };
  const goTickFor = (openAt: Date) => new Date(openAt.getTime() - GO_LEAD_MINUTES * 60_000);
  const oakville = (openAt: Date) =>
    live({
      window: win({
        id: 'w-oakville',
        municipality: 'oakville',
        openAt,
        sourceUrl:
          'https://www.oakville.ca/parks-recreation-culture/programs-activities/registered-programs/',
      }),
    });

  it('says nothing at 23:45 and texts the go reminder at 08:00', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    const h = harness({
      sequences: [oakville(START_OF_DAY)],
      recipients: BOTH_PARENTS,
      phones: NUMBERS,
    });

    const night = await runRegistrationSequenceCron(db(), h.deps, goTickFor(START_OF_DAY));

    expect(h.transport.sent).toEqual([]);
    expect(night.sent).toBe(0);
    expect(night.quiet).toBe(1);
    expect(night.skipped.open_copied_read_stamp).toBe(0);

    const morning = await runRegistrationSequenceCron(
      db(),
      h.deps,
      new Date('2026-08-25T12:00:00.000Z'),
    );
    expect(morning.sent).toBe(2);
    expect(h.composedMorning).toHaveLength(1);
    expect(h.composedMorning[0]?.had).toBeNull();
    expect(h.composedMorning[0]?.opensOn).toContain('August 25');
  });

  it('still sends the go leg to both parents where the town DID print the hour', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    const h = harness({
      sequences: [oakville(SEVEN_AM)],
      recipients: BOTH_PARENTS,
      phones: NUMBERS,
    });

    const result = await runRegistrationSequenceCron(db(), h.deps, goTickFor(SEVEN_AM));

    expect(result.sent).toBe(2);
    expect(result.skipped.open_copied_read_stamp).toBe(0);
    // The sentence, then the link, for each parent.
    expect(h.transport.sent.map((sent) => sent.to)).toEqual([
      '+14165550100',
      '+14165550100',
      '+16475550199',
      '+16475550199',
    ]);
    expect(h.composedMorning).toHaveLength(1);
    expect(h.composedMorning[0]?.had).toBe('7 a.m.');
  });

  it('leaves the evening-before plan alone — it names a date, not a minute', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    const h = harness({
      sequences: [oakville(START_OF_DAY)],
      recipients: BOTH_PARENTS,
      phones: NUMBERS,
    });

    // 19:00 Toronto on 24 Aug, the battle-plan slot.
    const result = await runRegistrationSequenceCron(
      db(),
      h.deps,
      new Date('2026-08-24T23:00:00.000Z'),
    );

    expect(result.sent).toBe(2);
    expect(result.skipped.open_copied_read_stamp).toBe(0);
  });
});

/**
 * THE GAP THE 2026-09-17 AUDIT FOUND. The site promises a co-parent "the same radar and
 * reminders, on their own number", and the loop kept it — the weekly plan and the event
 * reminders both select `['primary_parent', 'co_parent']`. This ladder did not: it
 * joined on `role = 'primary_parent'` and texted one number, so the household's second
 * parent heard about the registration morning from their partner or not at all.
 *
 * What these cases pin is the shape of the fix rather than its mechanics: the ROW is
 * still one per family+window (one claim, one approval, one promise), and the SEND is
 * one per parent seat with its own key, its own gate verdict and its own thread.
 */
describe('the ladder reaches both parents, on their own numbers', () => {
  const BOTH: FamilyTextRecipient[] = [
    { parentUserId: 'user-1', timeZone: TZ, role: 'primary_parent' },
    { parentUserId: 'user-2', timeZone: TZ, role: 'co_parent' },
  ];
  const PHONES = { 'user-1': '+14165550100', 'user-2': '+16475550199' };

  it('sends the heads-up to both numbers under distinct keys, and promises the plan once', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    const h = harness({ sequences: [live()], recipients: BOTH, phones: PHONES });

    const result = await runRegistrationSequenceCron(db(), h.deps, HEADS_UP_TICK);

    expect(result.sent).toBe(2);
    expect(h.transport.sent.map((sent) => sent.to)).toEqual(['+14165550100', '+16475550199']);
    // One key each. `channel_messages.dedupe_key` is UNIQUE, so a family-scoped key
    // here is not a duplicate text — it is the second insert throwing.
    expect([...h.dedupeKeys]).toEqual([
      'registration_sequence:fam-1:w-1:heads_up:user-1',
      'registration_sequence:fam-1:w-1:heads_up:user-2',
    ]);
    // Each parent's own thread, so each one's reply has an antecedent the coach reads.
    expect(h.threaded.map((row) => row.parentUserId)).toEqual(['user-1', 'user-2']);
    // ONE plan promised. "I'll send your plan the evening before" is one plan for one
    // household; a promise per number is a debt Hale does not owe.
    expect(h.promised.map((row) => row.kind)).toEqual(['registration_plan']);
    expect(h.promised[0]?.channelMessageId).toBe('msg-1');
  });

  it('sends the same morning sentence to both, composed once', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    const h = harness({ sequences: [live()], recipients: BOTH, phones: PHONES });

    await runRegistrationSequenceCron(db(), h.deps, GO_TICK);

    const bodies = h.transport.bodies();
    expect(h.transport.sent).toHaveLength(4);
    expect(bodies[0]).toContain('composed morning opens');
    expect(h.composedMorning).toHaveLength(1);
    // Byte-identical: the registration morning is the household's, and two parents in
    // one house reading two different times for it is the failure this forbids.
    expect(bodies.slice(0, 2)).toEqual(bodies.slice(2));
  });

  /**
   * THE POSITIVE CONTROL. Every assertion above would also pass if the sweep had simply
   * started texting everybody twice, so the one-parent household has to come out
   * exactly as it did before: one send, one key, one thread, one promise.
   */
  it('leaves a household with one parent exactly as it was', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    const h = harness({ sequences: [live()] });

    const result = await runRegistrationSequenceCron(db(), h.deps, HEADS_UP_TICK);

    expect(result.sent).toBe(1);
    expect(h.transport.sent).toHaveLength(1);
    expect([...h.dedupeKeys]).toEqual(['registration_sequence:fam-1:w-1:heads_up:user-1']);
    expect(h.threaded).toHaveLength(1);
    expect(h.promised.map((row) => row.kind)).toEqual(['registration_plan']);
  });

  it('holds the parent the gate refuses and still sends to the other', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    const h = harness({
      sequences: [live()],
      recipients: BOTH,
      phones: PHONES,
      // The co-parent pressed STOP an hour ago. The live channel is the gate's answer,
      // and it is per parent — one seat leaving must not silence the other.
      enrolledFor: (parentUserId) => parentUserId !== 'user-2',
    });

    const result = await runRegistrationSequenceCron(db(), h.deps, HEADS_UP_TICK);

    expect(result.sent).toBe(1);
    expect(result.held.not_enrolled).toBe(1);
    expect(h.transport.sent.map((sent) => sent.to)).toEqual(['+14165550100']);
  });

  it('sends nothing, and says not_enrolled, for a household with no live number left', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    const h = harness({ sequences: [live()], recipients: [] });

    const result = await runRegistrationSequenceCron(db(), h.deps, HEADS_UP_TICK);

    // NOT counted quiet: a tick with nobody to text is a different fact from a tick
    // with nothing to say, and only one of them is a departed household.
    expect(result).toMatchObject({ sent: 0, quiet: 0 });
    expect(result.held.not_enrolled).toBe(1);
    expect(h.transport.sent).toEqual([]);
  });

  it('dedupes per parent, so a second fire in the interval sends to nobody', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    const h = harness({ sequences: [live()], recipients: BOTH, phones: PHONES });

    await runRegistrationSequenceCron(db(), h.deps, HEADS_UP_TICK);
    const second = await runRegistrationSequenceCron(
      db(),
      h.deps,
      new Date(HEADS_UP_TICK.getTime() + 300_000),
    );

    expect(second).toMatchObject({ sent: 0, deduped: 2 });
    expect(h.transport.sent).toHaveLength(2);
  });
});

describe('VIL-484 · the already-open evening draft is retried, sends at most once', () => {
  const OPEN_PAGE = async () =>
    coursePage({ PublicRegistrationStartDateValue: '2026-09-14T06:30' });

  it('writes it again after a miss and sends the one text that came back', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    let calls = 0;
    const h = harness({
      sequences: [bound()],
      fetchBody: OPEN_PAGE,
      clock: () => BATTLE_PLAN_TICK,
      composeEvening: async (_client, facts) => {
        calls += 1;
        return calls < 3 ? null : `written ${facts.situation}`;
      },
    });
    const result = await runRegistrationSequenceCron(db(), h.deps, BATTLE_PLAN_TICK);
    expect(calls).toBe(3);
    expect(result).toMatchObject({ sent: 1, failed: 0 });
    expect(h.transport.bodies()).toHaveLength(1);
    expect(h.transport.bodies()[0]).toContain('written already_open');
  });

  it('sends nothing and logs for #ops when every try fails', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    let calls = 0;
    const h = harness({
      sequences: [bound()],
      fetchBody: OPEN_PAGE,
      clock: () => BATTLE_PLAN_TICK,
      composeEvening: async () => {
        calls += 1;
        return null;
      },
    });
    const result = await runRegistrationSequenceCron(db(), h.deps, BATTLE_PLAN_TICK);
    expect(calls).toBe(3);
    expect(result).toMatchObject({ sent: 0, unwritten: 1 });
    expect(h.transport.bodies()).toEqual([]);
    expect([...h.dedupeKeys]).toEqual([]);
    const row = h.writes.find((w) => w.payload.actionTaken === 'registration_evening_unwritten');
    expect(row?.payload).toMatchObject({
      after: { situation: 'already_open', attempts: 3, ops: true },
    });
  });

  it('stops retrying once the text could no longer arrive in time', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    let calls = 0;
    const h = harness({
      sequences: [bound()],
      fetchBody: OPEN_PAGE,
      // The wall clock has passed the morning the ladder named.
      clock: () => new Date('2026-09-15T11:00:00.000Z'),
      composeEvening: async () => {
        calls += 1;
        return null;
      },
    });
    const result = await runRegistrationSequenceCron(db(), h.deps, BATTLE_PLAN_TICK);
    expect(calls).toBe(1);
    expect(result).toMatchObject({ sent: 0, unwritten: 1 });
  });

  it('sends nothing when another tick spent the key during a retry', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    let calls = 0;
    const h = harness({
      sequences: [bound()],
      fetchBody: OPEN_PAGE,
      clock: () => BATTLE_PLAN_TICK,
      composeEvening: async () => {
        calls += 1;
        return calls === 1 ? null : 'written';
      },
    });
    // A concurrent tick sends the leg while this one is retrying.
    const original = h.deps.dedupeActive;
    let checks = 0;
    h.deps.dedupeActive = async (database, key) => {
      checks += 1;
      return calls >= 2 ? true : original(database, key);
    };
    const result = await runRegistrationSequenceCron(db(), h.deps, BATTLE_PLAN_TICK);
    expect(checks).toBeGreaterThan(1);
    expect(result).toMatchObject({ sent: 0 });
    expect(h.transport.bodies()).toEqual([]);
  });

  it('does not retry an ordinary evening draft', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    let calls = 0;
    const h = harness({
      sequences: [bound()],
      fetchBody: async () => coursePage(),
      clock: () => BATTLE_PLAN_TICK,
      composeEvening: async () => {
        calls += 1;
        return null;
      },
    });
    await runRegistrationSequenceCron(db(), h.deps, BATTLE_PLAN_TICK);
    expect(calls).toBe(1);
  });
});

describe('VIL-484 · the moved morning is composed, with no fallback', () => {
  it('sends nothing when the morning text cannot be written', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    const h = harness({
      sequences: [bound()],
      fetchBody: async () => coursePage({ PublicRegistrationStartDateValue: '2026-09-15T07:30' }),
      composeMorning: async () => null,
    });
    const result = await runRegistrationSequenceCron(db(), h.deps, GO_TICK);
    expect(result).toMatchObject({ sent: 0, unwritten: 1 });
    expect(h.transport.bodies()).toEqual([]);
    expect([...h.dedupeKeys]).toEqual([]);
    const row = h.writes.find((w) => w.payload.actionTaken === 'registration_morning_unwritten');
    expect(row?.payload).toMatchObject({
      after: { leg: 'go', outcome: 'registration_morning_unwritten', situation: 'moved' },
    });
  });

  it('hands the page’s past open as already_open', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    const h = harness({
      sequences: [bound()],
      fetchBody: async () => coursePage({ PublicRegistrationStartDateValue: '2026-09-15T05:00' }),
    });
    await runRegistrationSequenceCron(db(), h.deps, GO_TICK);
    expect(h.composedMorning).toMatchObject([{ situation: 'already_open', language: 'en' }]);
  });

  const failing: Array<[string, 'bound' | null, (() => Promise<string>) | null]> = [
    ['municipal', null, null],
    ['prepared', 'bound', async () => coursePage()],
    [
      'page_unreadable',
      'bound',
      async () => {
        throw new Error('HTTP 503');
      },
    ],
    ['course_gone', 'bound', async () => COURSE_GONE_PAGE],
  ];
  it.each(failing)(
    'sends nothing and audits when the %s morning draft fails',
    async (situation, kind, fetchBody) => {
      vi.stubEnv('F14_ENABLED', 'true');
      const h = harness({
        sequences: [kind === 'bound' ? bound() : live()],
        ...(fetchBody ? { fetchBody } : {}),
        composeMorning: async () => null,
      });
      const result = await runRegistrationSequenceCron(db(), h.deps, GO_TICK);
      expect(result).toMatchObject({ sent: 0, unwritten: 1 });
      expect(h.transport.bodies()).toEqual([]);
      expect([...h.dedupeKeys]).toEqual([]);
      const row = h.writes.find((w) => w.payload.actionTaken === 'registration_morning_unwritten');
      expect(row?.payload).toMatchObject({
        after: {
          leg: 'go',
          situation: situation === 'municipal' || situation === 'prepared' ? 'opens' : situation,
        },
      });
    },
  );

  it('sends nothing when there is no model client at all', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    const h = harness({ sequences: [live()], client: null });
    const result = await runRegistrationSequenceCron(db(), h.deps, GO_TICK);
    expect(result).toMatchObject({ sent: 0, unwritten: 1 });
    expect(h.transport.bodies()).toEqual([]);
  });
});

describe('VIL-423 · a watch a parent’s link created', () => {
  /** Link watches are evaluated outside the per-run cap, so a family that pasted many
   * links cannot push a dated catalog ladder off the end of the run. */
  it('never takes a catalog ladder’s place under the per-run cap', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    const linkWatches = Array.from({ length: MAX_SEQUENCE_FAMILIES_PER_RUN }, (_, index) =>
      live({
        sequenceId: `link-${index}`,
        window: null,
        courseUrl: `https://register.example.org/courses/c-${index}`,
        courseOpensAt: null,
      }),
    );
    const h = harness({ sequences: [...linkWatches, live()] });

    const result = await runRegistrationSequenceCron(db(), h.deps, HEADS_UP_TICK);

    expect(result.undated).toBe(MAX_SEQUENCE_FAMILIES_PER_RUN);
    expect(result.sent).toBe(1);
    expect(result.failed).toBe(0);
  });
});

describe('VIL-423 · the send-time date check (REGISTRATION_DATE_CHECK)', () => {
  /** The stored opening, as the page states it: Tuesday 15 Sept, 06:30 Toronto. */
  const STORED = { date: '2026-09-15', time: '06:30' };
  /** The page moved the opening to Thursday 17 Sept, 06:30 Toronto. */
  const MOVED = { date: '2026-09-17', time: '06:30' };

  function verified(date: { date: string; time: string }): LiveRegistrationReading {
    return {
      sourceUrl: win().sourceUrl,
      checkedAt: HEADS_UP_TICK,
      reader: 'ai',
      status: 'verified',
      timeZone: TZ,
      dates: [{ kind: 'general_open', ...date, evidence: ['the page'] }],
      partialDates: [],
    };
  }
  const unverified: LiveRegistrationReading = {
    sourceUrl: win().sourceUrl,
    checkedAt: HEADS_UP_TICK,
    reader: 'ai',
    status: 'unverified',
    reason: 'unknown_time_zone',
    partialDates: [],
  };
  const unreadable: LiveRegistrationReading = {
    sourceUrl: win().sourceUrl,
    checkedAt: HEADS_UP_TICK,
    reader: 'ai',
    status: 'unreadable',
    reason: 'http_status',
  };

  /** A reader that answers one reading, and records every page it was asked for. */
  function pageSays(reading: LiveRegistrationReading) {
    const asked: string[] = [];
    const reader: RegistrationReader = async (target) => {
      asked.push(target.sourceUrl);
      return reading;
    };
    return { asked, createDateReader: () => reader };
  }

  function headsUpFacts(options: Parameters<typeof harness>[0]) {
    const facts: Array<{ opensOn: string; opensAt: string | null }> = [];
    const h = harness({
      ...options,
      composeHeadsUp: async (_client, input) => {
        facts.push({ opensOn: input.opensOn, opensAt: input.opensAt });
        return `composed heads-up opens ${input.opensOn}`;
      },
    });
    return { h, facts };
  }

  it('off: no page is read and the stored date goes out as before', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    // The harness default reader factory throws: reaching it would fail this test.
    const { h, facts } = headsUpFacts({ sequences: [live()] });
    const result = await runRegistrationSequenceCron(db(), h.deps, HEADS_UP_TICK);
    expect(result.sent).toBe(1);
    expect(facts).toEqual([{ opensOn: 'Tuesday, September 15, 2026', opensAt: '6:30 a.m.' }]);
    expect(result.dateCheck).toEqual({ agree: 0, disagree: 0, unread: 0 });
  });

  it('shadow: reads the page, logs the disagreement by window id, and changes nothing', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    vi.stubEnv('REGISTRATION_DATE_CHECK', 'shadow');
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const page = pageSays(verified(MOVED));
    const { h, facts } = headsUpFacts({
      sequences: [live()],
      createDateReader: page.createDateReader,
    });

    const result = await runRegistrationSequenceCron(db(), h.deps, HEADS_UP_TICK);

    expect(page.asked).toEqual([win().sourceUrl]);
    expect(result.sent).toBe(1);
    expect(facts).toEqual([{ opensOn: 'Tuesday, September 15, 2026', opensAt: '6:30 a.m.' }]);
    expect(result.dateCheck).toEqual({ agree: 0, disagree: 1, unread: 0 });
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({ windowId: 'w-1', mode: 'shadow', check: 'disagree' }),
      'registration date check',
    );
    expect(auditAfter(h.writes, 'registration_sequence_leg_sent')).toMatchObject({
      dateCheck: 'disagree',
    });
    info.mockRestore();
  });

  it('enforce: a page that agrees sends the stored date', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    vi.stubEnv('REGISTRATION_DATE_CHECK', 'enforce');
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const { h, facts } = headsUpFacts({
      sequences: [live()],
      createDateReader: pageSays(verified(STORED)).createDateReader,
    });
    const result = await runRegistrationSequenceCron(db(), h.deps, HEADS_UP_TICK);
    expect(result.sent).toBe(1);
    expect(facts).toEqual([{ opensOn: 'Tuesday, September 15, 2026', opensAt: '6:30 a.m.' }]);
    expect(result.dateCheck.agree).toBe(1);
  });

  it('enforce: a page that moved the date lends the text its own date, never the stale one', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    vi.stubEnv('REGISTRATION_DATE_CHECK', 'enforce');
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const { h, facts } = headsUpFacts({
      sequences: [live()],
      createDateReader: pageSays(verified(MOVED)).createDateReader,
    });

    const result = await runRegistrationSequenceCron(db(), h.deps, HEADS_UP_TICK);

    expect(result.sent).toBe(1);
    expect(facts).toEqual([{ opensOn: 'Thursday, September 17, 2026', opensAt: '6:30 a.m.' }]);
    expect(h.transport.bodies()[0]).not.toContain('September 15');
    expect(result.dateCheck.disagree).toBe(1);
  });

  it('enforce: the evening before carries the moved date too', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    vi.stubEnv('REGISTRATION_DATE_CHECK', 'enforce');
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const h = harness({
      sequences: [live()],
      createDateReader: pageSays(verified(MOVED)).createDateReader,
    });
    const result = await runRegistrationSequenceCron(db(), h.deps, BATTLE_PLAN_TICK);
    expect(result.sent).toBe(1);
    expect(h.composed).toHaveLength(1);
    expect(h.composed[0]).toMatchObject({ opensOn: 'Thursday, September 17, 2026' });
  });

  it('enforce: a page that cannot confirm the date gets the dateless text with the page link', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    vi.stubEnv('REGISTRATION_DATE_CHECK', 'enforce');
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const h = harness({
      sequences: [live({ optIn: 'pending' })],
      createDateReader: pageSays(unverified).createDateReader,
      composeHeadsUp: async () => {
        throw new Error('the dated heads-up must not be composed');
      },
    });

    const result = await runRegistrationSequenceCron(db(), h.deps, HEADS_UP_TICK);

    expect(result.sent).toBe(1);
    expect(h.unconfirmed).toHaveLength(1);
    expect(h.unconfirmed[0]).toMatchObject({
      why: 'page_unconfirmed',
      offer: true,
      window: expect.stringContaining('Fall 2026'),
      who: 'Maya',
      language: 'en',
    });
    // The facts carry no opening at all, so the text cannot state the unconfirmed one.
    expect(JSON.stringify(h.unconfirmed[0])).not.toMatch(/September 15|6:30/);
    // The link is data: the writer is never handed it, and code puts it on its own line
    // after the writer's text, exactly once.
    expect(JSON.stringify(h.unconfirmed[0])).not.toContain(win().sourceUrl);
    const wire = h.transport.bodies()[0] ?? '';
    expect(wire.startsWith(`composed unconfirmed page_unconfirmed\n${win().sourceUrl}`)).toBe(true);
    expect(wire.split(win().sourceUrl)).toHaveLength(2);
    expect(auditAfter(h.writes, 'registration_sequence_leg_sent')).toMatchObject({
      leg: 'heads_up',
      dateCheck: 'unread',
      version: 'date_unconfirmed',
    });
    expect(result.dateCheck.unread).toBe(1);
  });

  it('enforce: an approved heads-up without a date promises no plan', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    vi.stubEnv('REGISTRATION_DATE_CHECK', 'enforce');
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const h = harness({
      sequences: [live()],
      createDateReader: pageSays(unreadable).createDateReader,
    });
    await runRegistrationSequenceCron(db(), h.deps, HEADS_UP_TICK);
    expect(h.unconfirmed[0]).toMatchObject({ why: 'page_unreadable', offer: false });
    expect(h.promised).toEqual([]);

    // Positive control: the same household, the page agreeing, is promised its plan.
    const agreed = harness({
      sequences: [live()],
      createDateReader: pageSays(verified(STORED)).createDateReader,
    });
    await runRegistrationSequenceCron(db(), agreed.deps, HEADS_UP_TICK);
    expect(agreed.promised).toHaveLength(1);
  });

  it('enforce: an unwritten dateless text sends nothing, by name', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    vi.stubEnv('REGISTRATION_DATE_CHECK', 'enforce');
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const h = harness({
      sequences: [live()],
      createDateReader: pageSays(unverified).createDateReader,
      composeDateUnconfirmed: async () => null,
    });
    const result = await runRegistrationSequenceCron(db(), h.deps, HEADS_UP_TICK);
    expect(result).toMatchObject({ sent: 0, unwritten: 1 });
    expect(h.transport.sent).toEqual([]);
    expect(auditAfter(h.writes, 'registration_leg_unwritten')).toMatchObject({
      version: 'date_unconfirmed',
    });
  });

  it('enforce: the go leg says nothing when the page does not confirm the minute', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    vi.stubEnv('REGISTRATION_DATE_CHECK', 'enforce');
    vi.spyOn(console, 'info').mockImplementation(() => {});
    for (const reading of [unverified, verified(MOVED)]) {
      const h = harness({
        sequences: [live()],
        createDateReader: pageSays(reading).createDateReader,
      });
      const result = await runRegistrationSequenceCron(db(), h.deps, GO_TICK);
      expect(h.transport.sent).toEqual([]);
      expect(result.skipped.date_unconfirmed).toBe(1);
      expect(result.quiet).toBe(0);
    }
    // Positive control: the page agreeing, the go leg goes.
    const agreed = harness({
      sequences: [live()],
      createDateReader: pageSays(verified(STORED)).createDateReader,
    });
    const result = await runRegistrationSequenceCron(db(), agreed.deps, GO_TICK);
    expect(result.sent).toBe(1);
  });

  it('a bound course is not checked against the window page: its own page is read at send time', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    vi.stubEnv('REGISTRATION_DATE_CHECK', 'enforce');
    // The harness default reader factory throws: a check here would fail the test.
    const h = harness({ sequences: [bound()] });
    const result = await runRegistrationSequenceCron(db(), h.deps, HEADS_UP_TICK);
    expect(result.failed).toBe(0);
    expect(result.sent).toBe(1);
    expect(result.dateCheck).toEqual({ agree: 0, disagree: 0, unread: 0 });
  });
});
