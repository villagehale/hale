import { randomUUID } from 'node:crypto';
import type { AgentClient } from '@hale/agent';
import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeTransport } from '~/lib/channel/intake/transport';
import { LinqSendError } from '~/lib/channel/linq/transport';
import type { ProactiveHoldReason } from '~/lib/channel/outbound-gate';
import type {
  ExtractedEvent,
  ExtractionKind,
  FamilyChildRef,
  SentinelClassification,
} from '~/lib/sentinel';
import { loadCorrelationCandidates } from '~/lib/sentinel/candidates';
import { correlateExtraction } from '~/lib/sentinel/correlate';
import { classifyChildEventEmail } from '~/lib/sentinel/pipeline';
import { type ScriptedNoticeWriter, scriptedNoticeWriter } from '~/lib/testing/email-alert-notice';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import { isStage } from '~/lib/testing/structured-reply';
import {
  BOOKING_CONFIDENCE_FLOOR,
  bookingDraft,
  readDueBookings,
  recordActivityBooking,
  stampBookingEvent,
} from './booking';
import { type EmailAlertPorts, alertParentForEmail, alertParentForGmailSweep } from './email-alert';
import { handleEmailAlertOfferReply, loadOpenEmailAlertOffers } from './email-alert-offer';

/**
 * THE BOOKING — the decision, the write, and the two things that must not happen.
 *
 * pglite rather than fakes, because the questions that matter here are SQL: the unique
 * index on (connection, message) that makes a re-fired sweep idempotent, the left join in
 * `readDueBookings` that decides whether the placement reader or this one owns a due item,
 * and — through the REAL `loadCorrelationCandidates` — whether a receipt for a class the
 * family already holds is offered a second time. A fake reader answers all three from
 * whatever it was handed.
 *
 * The classifier is an injected PORT with a literal result, not a mocked Claude (rule #8):
 * its quality is the eval suite's job, and what is under test here is what Hale DOES with
 * a verdict.
 */

let db: TestDb;
let family: { familyId: string; parentUserId: string };
let INTEGRATION: string;

const NOW = new Date('2026-09-17T15:00:00.000Z');
/** A Saturday morning in Toronto, nine days out — past the reminder horizon on purpose,
 * so nothing in this file depends on the converger. */
const FIRST_SESSION = '2026-09-26T13:00:00.000Z';
const PHONE = '+14165551234';

const ENVELOPE = {
  subject: 'Registration Confirmation - Swim Level 2',
  from: 'Brookfield Recreation <noreply@recreation.brookfield.example.ca>',
  snippet: "You're registered for Swim Level 2.",
  receivedAt: '2026-09-17T14:00:00.000Z',
};

beforeAll(async () => {
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
});

beforeEach(async () => {
  family = await seedFamily(db.database);
  INTEGRATION = randomUUID();
  vi.stubEnv('F14_ENABLED', 'true');
  vi.stubEnv('EMAIL_ALERT_ENABLED', 'true');
  vi.stubEnv('BOOKED_DETECTION_ENABLED', 'true');
  vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function classified(
  over: Partial<ExtractedEvent> & {
    kind?: ExtractionKind;
    teenContent?: boolean;
    teenAttributed?: boolean;
    sourceConfidence?: number;
    matchedEventRef?: SentinelClassification['extraction'] extends null
      ? never
      : { table: 'family_events' | 'week_plans_item'; id: string } | null;
  } = {},
): SentinelClassification {
  const {
    kind = 'booking_confirmation',
    teenContent = false,
    teenAttributed = false,
    sourceConfidence = 0.92,
    matchedEventRef = null,
    ...event
  } = over;
  return {
    status: 'classified',
    familyId: family.familyId,
    messageId: 'm1',
    extraction: {
      kind,
      event: {
        title: 'Swim Level 2',
        childRef: null,
        originalTime: null,
        newTime: FIRST_SESSION,
        location: 'the Leisure Centre',
        ...event,
      },
      sourceConfidence,
      quoteEvidence: "You're registered for Swim Level 2.",
      teenContent,
      teenAttributed,
      matchedEventRef,
    },
    usage: { triage: { promptTokens: 1, completionTokens: 1 }, extract: null },
  };
}

interface Harness {
  ports: EmailAlertPorts;
  transport: FakeTransport;
  threaded: Array<{ familyId: string; parentUserId: string; body: string }>;
  writer: ScriptedNoticeWriter;
}

function harness(
  over: {
    classification?: SentinelClassification;
    sendThrows?: LinqSendError;
    /** The REAL correlation, over the REAL candidate loader, when the test is about
     * whether a class the family already holds is offered again. */
    correlate?: boolean;
    /** The outbound chokepoint says no — the branch that returns before every post-send
     * line, and the one a closer that runs only after a send would never reach. */
    gateHold?: ProactiveHoldReason;
    /** A BATCH: one verdict per message id, for the sweep tests where the order two
     * emails are read in is the whole question. */
    byMessage?: Record<string, SentinelClassification>;
  } = {},
): Harness {
  const transport = new FakeTransport();
  const threaded: Harness['threaded'] = [];
  const writer = scriptedNoticeWriter();
  return {
    transport,
    threaded,
    writer,
    ports: {
      familyChildren: writer.familyChildren,
      writeNotice: writer.writeNotice,
      parentLanguage: writer.parentLanguage,
      classify: async (envelope) => {
        const base = over.byMessage?.[envelope.messageId] ?? over.classification ?? classified();
        if (!over.correlate || base.extraction === null) return base;
        const candidates = await loadCorrelationCandidates(db.database, family.familyId);
        return {
          ...base,
          extraction: {
            ...base.extraction,
            matchedEventRef: correlateExtraction(
              {
                kind: base.extraction.kind,
                title: base.extraction.event.title,
                originalTime: base.extraction.event.originalTime,
                newTime: base.extraction.event.newTime,
              },
              candidates,
            ),
          },
        };
      },
      gate: async () =>
        over.gateHold
          ? { allowed: false, reason: over.gateHold }
          : { allowed: true, optOut: 'full' },
      resolvePhone: async () => PHONE,
      transport: over.sendThrows
        ? {
            async send() {
              throw over.sendThrows;
            },
          }
        : transport,
      threadMessage: async (_db, input) => {
        threaded.push(input);
        return 'conv-1';
      },
      timeZone: async () => 'America/Toronto',
      rereadEnvelope: async () => null,
      // The kid judge, stubbed. These tests are about the booking write.
      screenFamily: async () => 'kid',
    },
  };
}

function alert(h: Harness, messageId = 'm1', now = NOW) {
  return alertParentForEmail(
    db.database,
    {
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      integrationId: INTEGRATION,
      messageId,
      threadId: `t-${messageId}`,
      labelIds: ['INBOX'],
      envelope: ENVELOPE,
      timeZone: 'America/Toronto',
      now,
    },
    h.ports,
  );
}

function bookingRows() {
  return db.database
    .select()
    .from(schema.activityBookings)
    .where(eq(schema.activityBookings.familyId, family.familyId));
}

function offerRows() {
  return db.database
    .select()
    .from(schema.emailAlertOffers)
    .where(eq(schema.emailAlertOffers.familyId, family.familyId));
}

function auditRows() {
  return db.database
    .select()
    .from(schema.auditLog)
    .where(eq(schema.auditLog.familyId, family.familyId));
}

/** The one shape `bookingDraft` takes, with the clean confirmation as the baseline. */
const DRAFT_INPUT = {
  kind: 'booking_confirmation' as ExtractionKind,
  event: {
    title: 'Swim Level 2',
    childRef: null,
    originalTime: null,
    newTime: FIRST_SESSION,
    location: 'the Leisure Centre',
  },
  from: ENVELOPE.from,
  teenContent: false,
  teenAttributed: false,
  sourceConfidence: 0.92,
  matchedEventRef: null,
  title: 'Swim Level 2',
  titleIsFallback: false,
  location: 'the Leisure Centre',
  address: null,
  now: NOW,
};

describe('bookingDraft', () => {
  it('accepts a clean confirmation - the POSITIVE CONTROL for the six refusals below', () => {
    // Without this, six absence assertions pass on a function that refuses everything.
    expect(bookingDraft(DRAFT_INPUT)).toEqual({
      ok: true,
      draft: {
        providerHost: 'recreation.brookfield.example.ca',
        title: 'Swim Level 2',
        firstSessionAt: new Date(FIRST_SESSION),
        location: 'the Leisure Centre',
        address: null,
        eventId: null,
        // The session, folded once and here. The stored string is what the count is read
        // on, so it is pinned by value rather than by "not null".
        sessionKey: 'recreation.brookfield.example.ca|swim level 2|2026-09-26T13:00:00.000Z',
      },
    });
  });

  it('names each of the six refusals separately, never one bucket for all of them', () => {
    // A discriminated union rather than `| null`, so the cron summary can say WHICH floor
    // a confirmation fell at (rule #11).
    expect(bookingDraft({ ...DRAFT_INPUT, kind: 'new_event' })).toEqual({
      ok: false,
      reason: 'not_a_booking',
    });
    expect(bookingDraft({ ...DRAFT_INPUT, teenContent: true })).toEqual({
      ok: false,
      reason: 'teen_content',
    });
    // The DETERMINISTIC half of the same floor, and its own name: the model said nothing
    // and the child's date of birth said everything.
    expect(bookingDraft({ ...DRAFT_INPUT, teenAttributed: true })).toEqual({
      ok: false,
      reason: 'teen_attributed',
    });
    expect(
      bookingDraft({ ...DRAFT_INPUT, event: { ...DRAFT_INPUT.event, newTime: null } }),
    ).toEqual({ ok: false, reason: 'no_first_session' });
    expect(
      bookingDraft({
        ...DRAFT_INPUT,
        sourceConfidence: BOOKING_CONFIDENCE_FLOOR - 0.01,
      }),
    ).toEqual({ ok: false, reason: 'below_confidence' });
    // The renderer substitutes its OWN words when a vendor's title sanitises to nothing,
    // and those words are the object of a sentence, not the name of a class. Booking them
    // would have Hale ask "how did a spot go?" four days later - and the offer path has
    // already refused this same email on the same emptiness, so the row would outlive a
    // CTA that was never printed.
    expect(bookingDraft({ ...DRAFT_INPUT, title: '' })).toEqual({
      ok: false,
      reason: 'no_title',
    });
    // ...and the same refusal when the renderer's OWN words arrive under the flag rather
    // than as an empty string. Both shapes reach this function now that `renderedTitle`
    // hands over one answer, and a row titled "a spot" is the thing neither may write.
    expect(bookingDraft({ ...DRAFT_INPUT, title: 'a spot', titleIsFallback: true })).toEqual({
      ok: false,
      reason: 'no_title',
    });
  });

  it('refuses a first session already in the past, and an unparseable one', () => {
    expect(
      bookingDraft({
        ...DRAFT_INPUT,
        event: { ...DRAFT_INPUT.event, newTime: '2026-09-01T13:00:00.000Z' },
      }),
    ).toEqual({ ok: false, reason: 'no_first_session' });
    expect(
      bookingDraft({ ...DRAFT_INPUT, event: { ...DRAFT_INPUT.event, newTime: 'next Saturday' } }),
    ).toEqual({ ok: false, reason: 'no_first_session' });
  });

  it('is stricter than the alert: 0.7 is the floor, and the alert still speaks at 0.6', () => {
    // The text may go out and be merely a text; a booking is a fact Hale acts on a week
    // later. The boundary itself, not a number near it.
    expect(BOOKING_CONFIDENCE_FLOOR).toBe(0.7);
    expect(bookingDraft({ ...DRAFT_INPUT, sourceConfidence: 0.7 }).ok).toBe(true);
    expect(bookingDraft({ ...DRAFT_INPUT, sourceConfidence: 0.6 })).toEqual({
      ok: false,
      reason: 'below_confidence',
    });
  });

  it('takes the bare domain and never the display name or the local part', () => {
    // The display name can carry a child's program name and the local part can be
    // `parent.name@`; the domain is the whole of what provenance needs.
    const draft = bookingDraft({
      ...DRAFT_INPUT,
      from: '"Swim Level 2 - Mia Chen" <mia.chen.parent@Recreation.Brookfield.Example.CA>',
    });
    expect(draft.ok && draft.draft.providerHost).toBe('recreation.brookfield.example.ca');
  });

  it('writes a family_events ref as event_id and a week_plans_item ref as nothing', () => {
    // The follow-up reader joins family_events; a week-plan id would not resolve there,
    // and a week-plan item is not a calendar row.
    const eventId = randomUUID();
    const matched = bookingDraft({
      ...DRAFT_INPUT,
      matchedEventRef: { table: 'family_events', id: eventId },
    });
    expect(matched.ok && matched.draft.eventId).toBe(eventId);

    const planned = bookingDraft({
      ...DRAFT_INPUT,
      matchedEventRef: { table: 'week_plans_item', id: randomUUID() },
    });
    expect(planned.ok && planned.draft.eventId).toBeNull();
  });

  it('keeps the address only beside a place it does not repeat', () => {
    const addressOf = (location: string | null, address: string | null) => {
      const draft = bookingDraft({ ...DRAFT_INPUT, location, address });
      return draft.ok ? draft.draft.address : 'refused';
    };
    // Positive control: a place and its own street address.
    expect(addressOf('the Leisure Centre', '450 Example Road')).toBe('450 Example Road');
    // No place, no address: the venue is the place, and the address only completes it.
    expect(addressOf(null, '450 Example Road')).toBeNull();
    // Already in the place: sending it again would say it twice.
    expect(addressOf('Leisure Centre, 450 Example Road', '450 example road')).toBeNull();
    expect(addressOf('the Leisure Centre', null)).toBeNull();
  });
});

/**
 * THE TEEN FLOOR, driven through the REAL sentinel rather than a hand-written extraction.
 *
 * The defect this pins was not inside either gate — it was that the two were
 * COMPLEMENTARY. `resolveTeenContent` forces the model's flag from the child's age only
 * for an `unclear` kind or a sub-0.7 confidence; `bookingDraft` accepts only a
 * `booking_confirmation` at 0.7 or above. Exactly the region a booking lives in is the
 * region the age-based force never fires in, so a 14-year-old's confident receipt was
 * written down and asked about four days later — against this table's own doc, which says
 * a 13+ child's confirmation writes NO ROW AT ALL.
 *
 * A hand-written extraction with `teenContent: false` would hide that, because it is the
 * PIPELINE'S OWN ANSWER that is wrong. So the classification here comes from
 * `classifyChildEventEmail` with the real skills off disk and only the model's two answers
 * scripted (rule #8).
 */
describe('the teen floor (rule #1)', () => {
  const TEEN: FamilyChildRef = { id: 'child-teen', name: 'Maya', ageInMonths: 168 };
  const PRESCHOOLER: FamilyChildRef = { id: 'child-leo', name: 'Leo', ageInMonths: 60 };
  const USAGE = { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: null };

  function scriptedClient(extraction: Record<string, unknown>): AgentClient {
    const create = vi.fn(async (params: { tools?: Array<{ name: string }> }) =>
      isStage(params, 'triage', 'child_related')
        ? {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  child_related: true,
                  confidence: 0.95,
                  rationale: 'registration receipt',
                }),
              },
            ],
            usage: USAGE,
          }
        : {
            content: [{ type: 'text', text: JSON.stringify(extraction) }],
            usage: USAGE,
          },
    );
    return { messages: { create } } as unknown as AgentClient;
  }

  function sentinel(
    children: readonly FamilyChildRef[],
    over: { childRef: string | null; teenFlag?: boolean },
  ): Promise<SentinelClassification> {
    return classifyChildEventEmail(
      { familyId: family.familyId, messageId: 'm1', ...ENVELOPE },
      {
        client: scriptedClient({
          kind: 'booking_confirmation',
          event: {
            title: 'Swim Level 2',
            child_ref: over.childRef,
            original_time: null,
            new_time: FIRST_SESSION,
            location: 'the Leisure Centre',
          },
          source_confidence: 0.92,
          quote_evidence: "You're registered for Swim Level 2.",
          teen_content: over.teenFlag ?? false,
        }),
        children,
        fetchBody: async () => "You're registered for Swim Level 2.",
        correlationCandidates: [],
      },
    );
  }

  it('writes no row for a confident receipt attributed to a 14-year-old, though the model raised no flag', async () => {
    const classification = await sentinel([TEEN, PRESCHOOLER], { childRef: TEEN.id });
    // ON THE RECORD, because it is the whole reason the second gate has to exist: the
    // model-flag gate is SILENT here by design (the school/logistics carve-out), and a
    // confident booking_confirmation can never be `unclear` or below 0.7 and still reach
    // the booking floor. The date of birth is the only thing left that knows.
    expect(classification.extraction?.teenContent).toBe(false);
    expect(classification.extraction?.teenAttributed).toBe(true);

    const h = harness({ classification });
    await expect(alert(h)).resolves.toEqual({
      alert: 'sent',
      booking: 'teen_attributed',
      going: 'teen_attributed',
    });
    await expect(bookingRows()).resolves.toEqual([]);
  });

  it("still refuses on the model's own flag, with no child attributed at all", async () => {
    // The existing gate, unweakened: `teen_content` keeps its exact name and its exact
    // trigger, and the new one is an OR beside it rather than a replacement.
    const classification = await sentinel([TEEN], { childRef: null, teenFlag: true });
    expect(classification.extraction?.teenContent).toBe(true);
    expect(classification.extraction?.teenAttributed).toBe(false);

    const h = harness({ classification });
    await expect(alert(h)).resolves.toEqual({
      alert: 'sent',
      booking: 'teen_content',
      going: null,
    });
    await expect(bookingRows()).resolves.toEqual([]);
  });

  it('books the five-year-old - the POSITIVE CONTROL both refusals need', async () => {
    const classification = await sentinel([TEEN, PRESCHOOLER], { childRef: PRESCHOOLER.id });
    expect(classification.extraction?.teenAttributed).toBe(false);

    const h = harness({ classification });
    await expect(alert(h)).resolves.toEqual({
      alert: 'sent',
      booking: 'recorded',
      going: 'going_dark',
    });
    await expect(bookingRows()).resolves.toHaveLength(1);
  });

  it('books a receipt naming no child at all - the residual, asserted rather than assumed', async () => {
    // Most municipal receipts name nobody. If the new gate had been written on "a teen is
    // in this household" rather than "this receipt is about the teen", this is the case it
    // would have silently taken down with it.
    const classification = await sentinel([TEEN], { childRef: null });
    expect(classification.extraction?.teenAttributed).toBe(false);

    const h = harness({ classification });
    await expect(alert(h)).resolves.toEqual({
      alert: 'sent',
      booking: 'recorded',
      going: 'going_dark',
    });
    await expect(bookingRows()).resolves.toHaveLength(1);
  });
});

/**
 * THE CANCELLATION CLOSER — the provider says the class is off, so Hale stops holding it.
 *
 * Without this the branch shipped a booking that nothing could ever close: four days after
 * a class the provider cancelled, the follow-up asks "how did it go?" about something that
 * never happened, and the parent was told about the cancellation in the same breath.
 *
 * IT RUNS BEFORE THE GATE, on purpose. A hold returns before every post-send line, and the
 * Gmail cursor has already advanced past this message — so a closer that ran only after a
 * send would leave the 23:40 cancellation permanently unread. The quiet-hours case below IS
 * the test of that placement.
 */
describe('a provider cancellation closes what it cancelled', () => {
  /** The receipt that put the booking in the table. */
  async function booked(messageId = 'm1') {
    await expect(alert(harness(), messageId)).resolves.toEqual({
      alert: 'sent',
      booking: 'recorded',
      going: 'going_dark',
    });
  }

  function cancellation(title: string, gateHold?: ProactiveHoldReason) {
    return harness({
      classification: classified({
        kind: 'cancellation',
        title,
        newTime: null,
        originalTime: FIRST_SESSION,
      }),
      gateHold,
    });
  }

  it('stamps the booking at 23:40, when the text itself was held', async () => {
    await booked();
    // The vendor's second email spells the class differently. One normaliser — casefold,
    // collapse whitespace, trim — and nothing else: no instant equality (a cancellation
    // rarely repeats the time), no location, no fuzzy match.
    // Case and whitespace, and — separately — a weekday abbreviation. No instant
    // equality and no fuzzy match: "Swim Level 2" must not close "Swim Level 1".
    const h = cancellation('  swim   LEVEL 2 ', 'quiet_hours');
    await expect(alert(h, 'm2')).resolves.toEqual({
      alert: 'gate_refused:quiet_hours',
      booking: null,
      going: null,
    });
    expect(h.transport.sent).toEqual([]);

    const rows = await bookingRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.cancelledAt).toEqual(NOW);

    const closed = (await auditRows()).filter(
      (row) => row.actionTaken === 'activity_booking_cancelled',
    );
    expect(closed).toHaveLength(1);
    expect(closed[0]).toMatchObject({
      targetTable: 'activity_bookings',
      targetId: rows[0]?.id,
    });
    // EXACTLY one flag, and `toEqual` rather than `toMatchObject` on purpose: the whole
    // rule for this row is that it carries nothing of the email, and a subset match would
    // pass with the provider's domain sitting beside it.
    expect(closed[0]?.after).toEqual({ offerWithdrawn: true });
  });

  it('takes the closed booking out of the follow-up reader', async () => {
    await booked();
    const window = {
      floor: new Date('2026-09-21T13:00:00.000Z'),
      latest: new Date('2026-09-27T13:00:00.000Z'),
    };
    // The positive control FIRST: without it, the assertion below passes on a reader that
    // returns nothing for any reason at all.
    await expect(readDueBookings(db.database, family.familyId, window)).resolves.toHaveLength(1);

    await alert(cancellation('Swim Level 2'), 'm2');
    await expect(readDueBookings(db.database, family.familyId, window)).resolves.toEqual([]);
  });

  it('takes the standing calendar offer down with it', async () => {
    // THE LATE YES. The offer stands for 24 hours; the cancellation arrives in hour three.
    // Without this, a parent who reads their texts at bedtime says YES to the morning's
    // "Want it on your calendar?" and Hale places - and then reminds twice about, and puts
    // in the week plan - a class its OWN text said was called off. The offer is the last
    // live path from a cancelled booking to the family's calendar.
    //
    // WITHDRAWN BY ITS EXPIRY, which is the column's own contract ("when the offer stops
    // being answerable", applied at the one reader) rather than a resolution: nothing was
    // added and nothing was declined, the parent never answered at all, and the CHECK on
    // that table makes half a resolution unwritable for exactly that reason.
    await booked();
    await expect(offerRows()).resolves.toHaveLength(1);

    await alert(cancellation('Swim Level 2'), 'm2');

    const later = new Date(NOW.getTime() + 6 * 60 * 60 * 1000);
    await expect(
      loadOpenEmailAlertOffers(db.database, {
        familyId: family.familyId,
        parentUserId: family.parentUserId,
        now: later,
      }),
    ).resolves.toEqual([]);

    // ...and the bare YES therefore has nothing to place.
    await expect(
      handleEmailAlertOfferReply(db.database, {
        familyId: family.familyId,
        parentUserId: family.parentUserId,
        offerId: randomUUID(),
        polarity: 'yes',
        parentReply: 'yes',
        now: later,
      }),
    ).resolves.toEqual({ status: 'no_open_offer' });
    await expect(
      db.database
        .select()
        .from(schema.familyEvents)
        .where(eq(schema.familyEvents.familyId, family.familyId)),
    ).resolves.toEqual([]);

    // The trail says the offer went with it: one flag, on the row that already records
    // the closing.
    const closed = (await auditRows()).filter(
      (row) => row.actionTaken === 'activity_booking_cancelled',
    );
    expect(closed).toHaveLength(1);
    expect(closed[0]?.after).toEqual({ offerWithdrawn: true });
  });

  it("leaves the OTHER class's offer standing", async () => {
    // THE POSITIVE CONTROL, and it is about the KEY. A household holds two classes from
    // one provider; one is called off. Without this, the assertion above passes on a
    // closer that withdraws every open offer this parent has — which would silently eat
    // the calendar question for a class that is still going ahead.
    await booked();
    const second = harness({ classification: classified({ title: 'Skating Level 1' }) });
    await expect(alert(second, 'm2')).resolves.toEqual({
      alert: 'sent',
      booking: 'recorded',
      going: 'going_dark',
    });
    await expect(offerRows()).resolves.toHaveLength(2);

    await alert(cancellation('Swim Level 2'), 'm3');

    const later = new Date(NOW.getTime() + 6 * 60 * 60 * 1000);
    const open = await loadOpenEmailAlertOffers(db.database, {
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      now: later,
    });
    expect(open.map((offer) => offer.title)).toEqual(['Skating Level 1']);
  });

  it('closes nothing when the writer says the cancellation is not about the kids', async () => {
    await booked();
    for (const why of ['not_about_the_kids', 'unclear', 'unwritten'] as const) {
      const h = cancellation('Swim Level 2');
      h.ports.writeNotice = async () => ({ send: false, why });
      await alert(h, `m-${why}`);
      expect(h.transport.sent).toEqual([]);
      await expect(bookingRows().then((r) => r[0]?.cancelledAt)).resolves.toBeNull();
    }
    // The writer's yes is what closes it.
    await alert(cancellation('Swim Level 2'), 'm-yes');
    await expect(bookingRows().then((r) => r[0]?.cancelledAt)).resolves.toEqual(NOW);
  });

  it('leaves a different class from the same provider alone', async () => {
    await booked();
    await alert(cancellation('Skating Level 1'), 'm2');
    await expect(bookingRows().then((r) => r[0]?.cancelledAt)).resolves.toBeNull();
  });

  it('closes a class whose title only differs by a weekday abbreviation', async () => {
    const h = harness({ classification: classified({ title: 'Parent and Tot Tuesday' }) });
    await expect(alert(h)).resolves.toMatchObject({ booking: 'recorded' });

    await alert(cancellation('Parent and Tot (Tues)'), 'm2');
    await expect(bookingRows().then((rows) => rows[0]?.cancelledAt)).resolves.toEqual(NOW);
  });

  it('does not close a different weekday or a different level', async () => {
    const h = harness({ classification: classified({ title: 'Art Tues' }) });
    await expect(alert(h)).resolves.toMatchObject({ booking: 'recorded' });

    await alert(cancellation('Art Thursday'), 'm2');
    await expect(bookingRows().then((rows) => rows[0]?.cancelledAt)).resolves.toBeNull();

    await alert(cancellation('Swim Level 1'), 'm3');
    await expect(bookingRows().then((rows) => rows[0]?.cancelledAt)).resolves.toBeNull();

    await alert(cancellation('Art Tuesday'), 'm4');
    await expect(bookingRows().then((rows) => rows[0]?.cancelledAt)).resolves.toEqual(NOW);
  });

  it('leaves a session that already happened alone', async () => {
    // Closing a past booking would erase a class the family actually went to, and take its
    // "how did it go?" down with it. The closer is about the FUTURE the family still holds.
    await booked();
    await db.database
      .update(schema.activityBookings)
      .set({ firstSessionAt: new Date('2026-09-10T13:00:00.000Z') })
      .where(eq(schema.activityBookings.familyId, family.familyId));

    await alert(cancellation('Swim Level 2'), 'm2');
    await expect(bookingRows().then((r) => r[0]?.cancelledAt)).resolves.toBeNull();
  });

  it('changes nothing on a second cancellation of the same class', async () => {
    await booked();
    await alert(cancellation('Swim Level 2'), 'm2');
    const later = new Date('2026-09-17T16:00:00.000Z');
    await alert(cancellation('Swim Level 2'), 'm3', later);

    // The first stamp stands, and the trail records one closing rather than two: a second
    // audit row would be a second claim about the same fact (rule #6).
    await expect(bookingRows().then((r) => r[0]?.cancelledAt)).resolves.toEqual(NOW);
    expect(
      (await auditRows()).filter((row) => row.actionTaken === 'activity_booking_cancelled'),
    ).toHaveLength(1);
  });
});

/**
 * ONE SWEEP, TWO EMAILS, READ IN THE ORDER THEY WERE SENT.
 *
 * A batch is handled OLDEST FIRST, so a receipt is written down before the provider's later
 * "CANCELLED" reaches the closer, and the closer finds the row it cancels. The parent hears
 * "you're in" and then "it's off", which is the order the provider said them in: the last
 * word is the newest email's. And a re-registration NEWER than a cancellation is read after
 * it, so it is never closed by the email it follows.
 */
describe('one sweep with a receipt and a cancellation', () => {
  const RECEIPT = {
    ...ENVELOPE,
    messageId: 'm-receipt',
    threadId: 't-receipt',
    labelIds: ['INBOX'],
    receivedAt: '2026-09-17T14:00:00.000Z',
  };
  const CANCELLED = {
    ...ENVELOPE,
    messageId: 'm-cancelled',
    threadId: 't-cancelled',
    labelIds: ['INBOX'],
    subject: 'CANCELLED - Swim Level 2',
    snippet: 'Swim Level 2 on Sep 26 has been cancelled.',
    receivedAt: '2026-09-17T14:30:00.000Z',
  };

  function batch(cancelledTitle: string): Harness {
    return harness({
      byMessage: {
        'm-receipt': classified(),
        'm-cancelled': classified({
          kind: 'cancellation',
          title: cancelledTitle,
          newTime: null,
          originalTime: FIRST_SESSION,
        }),
      },
    });
  }

  function sweep(h: Harness, envelopes: readonly (typeof RECEIPT)[]) {
    return alertParentForGmailSweep(
      db.database,
      {
        familyId: family.familyId,
        parentUserId: family.parentUserId,
        integrationId: INTEGRATION,
        seeding: false,
        envelopes,
        now: NOW,
      },
      h.ports,
    );
  }

  it('tells the receipt and then its cancellation, and the cancellation closes the booking', async () => {
    const h = batch('Swim Level 2');

    // Handed newest first; the sweep reads the receipt first because it was sent first.
    await expect(sweep(h, [CANCELLED, RECEIPT])).resolves.toEqual([
      { alert: 'sent', booking: 'recorded', going: 'going_dark' },
      { alert: 'sent', booking: 'not_a_booking', going: null },
    ]);

    expect(h.writer.seen.map((facts) => facts.email.kind)).toEqual([
      'booking_confirmation',
      'cancellation',
    ]);
    await expect(bookingRows().then((rows) => rows.map((r) => r.cancelledAt))).resolves.toEqual([
      NOW,
    ]);
    await expect(offerRows().then((rows) => rows.map((r) => r.expiresAt))).resolves.toEqual([NOW]);
  });

  it('leaves open the booking of a class the cancellation does not name', async () => {
    // THE POSITIVE CONTROL: the closer above closed what was named, not everything.
    const h = batch('Skating Level 1');

    await expect(
      sweep(h, [CANCELLED, RECEIPT]).then((all) => all.map((o) => o.alert)),
    ).resolves.toEqual(['sent', 'sent']);
    await expect(bookingRows().then((rows) => rows.map((r) => r.cancelledAt))).resolves.toEqual([
      null,
    ]);
  });

  it('keeps a re-registration newer than the cancellation', async () => {
    const h = batch('Swim Level 2');
    const rebooked = { ...RECEIPT, receivedAt: '2026-09-17T15:00:00.000Z' };

    await expect(sweep(h, [rebooked, CANCELLED])).resolves.toEqual([
      { alert: 'sent', booking: 'not_a_booking', going: null },
      { alert: 'sent', booking: 'recorded', going: 'going_dark' },
    ]);
    await expect(bookingRows().then((rows) => rows.map((r) => r.cancelledAt))).resolves.toEqual([
      null,
    ]);
  });
});

describe('the booking write', () => {
  it('writes one row after the send, with the audit row carrying ONLY { offered: true }', async () => {
    const h = harness();
    await expect(alert(h)).resolves.toEqual({
      alert: 'sent',
      booking: 'recorded',
      going: 'going_dark',
    });

    const rows = await bookingRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      parentUserId: family.parentUserId,
      integrationId: INTEGRATION,
      messageId: 'm1',
      providerHost: 'recreation.brookfield.example.ca',
      title: 'Swim Level 2',
      firstSessionAt: new Date(FIRST_SESSION),
      location: 'the Leisure Centre',
      eventId: null,
    });

    const audit = await auditRows();
    const booking = audit.find((row) => row.actionTaken === 'activity_booking_recorded');
    expect(booking).toMatchObject({
      targetTable: 'activity_bookings',
      targetId: rows[0]?.id,
    });
    // EXACTLY this object. `provider_host` is the SENDER, and this module's own rule for
    // `after` is enums and flags only - not the title, NOT the sender, not the subject -
    // because an audit row a support agent can read is a copy of the email in a table
    // that is never redacted. MUTATION: add providerHost (or title, or firstSessionAt)
    // to the `after` and this goes red.
    expect(booking?.after).toEqual({ offered: true });
  });

  it('is written AFTER the send: a refused transport leaves no booking and no offer', async () => {
    const h = harness({ sendThrows: new LinqSendError('21610', 400, true) });
    await expect(alert(h)).resolves.toEqual({ alert: 'send_failed', booking: null, going: null });

    // MUTATION: move the write above `ports.transport.send` and both of these go red.
    await expect(bookingRows()).resolves.toHaveLength(0);
    await expect(offerRows()).resolves.toHaveLength(0);
  });

  it('writes NO row for a receipt whose class has no name, and still sends the text', async () => {
    // `Reminder:` is a vendor label and nothing else, so `sanitizedTitle` leaves nothing
    // behind it. The text goes out in Hale's own words; the row does not exist to be
    // asked about.
    const h = harness({ classification: classified({ title: 'Reminder:' }) });
    await expect(alert(h)).resolves.toEqual({ alert: 'sent', booking: 'no_title', going: null });

    await expect(bookingRows()).resolves.toHaveLength(0);
    await expect(offerRows()).resolves.toHaveLength(0);
    expect(h.transport.sent).toHaveLength(1);
    // No row behind it, so the writer is told there is nothing to ask.
    expect(h.writer.seen[0]?.offer).toBeNull();
  });

  it("folds the row's place through the same one function the offer row uses", async () => {
    // The brief's rule for this row is that its strings go through the fold the wire uses:
    // they reach a parent later, in a reminder. Asserted as an EQUALITY with the offer row
    // rather than against a hand-copied expectation, so the two can never drift apart.
    const h = harness({
      classification: classified({
        location:
          'the \u201cRiverside\u201d Leisure Centre \u2014 Pool 2, 1200 Lakeshore Road West, Brookfield',
      }),
    });
    await expect(alert(h)).resolves.toEqual({
      alert: 'sent',
      booking: 'recorded',
      going: 'going_dark',
    });

    const [booking] = await bookingRows();
    const [offer] = await offerRows();
    expect(booking?.location).toBe(offer?.location);
    expect((booking?.location ?? '').length).toBeLessThanOrEqual(60);
  });

  it("writes the email's own street address beside the place, and none when it gives none", async () => {
    const h = harness({ classification: classified({ address: '450 Example Road, Brookfield' }) });
    await expect(alert(h)).resolves.toMatchObject({ alert: 'sent', booking: 'recorded' });
    const [booking] = await bookingRows();
    expect(booking).toMatchObject({
      location: 'the Leisure Centre',
      address: '450 Example Road, Brookfield',
    });
    // Rule #1: the street address is never copied into the audit trail.
    expect(JSON.stringify(await auditRows())).not.toContain('Example Road');

    family = await seedFamily(db.database);
    INTEGRATION = randomUUID();
    await expect(alert(harness())).resolves.toMatchObject({ booking: 'recorded' });
    const [unsourced] = await bookingRows();
    expect(unsourced).toMatchObject({ location: 'the Leisure Centre', address: null });

    // Too long to keep whole is none, never a clipped street line.
    family = await seedFamily(db.database);
    INTEGRATION = randomUUID();
    const long = `450 Example Road, ${'Unit 7 '.repeat(20)}Brookfield`;
    await expect(
      alert(harness({ classification: classified({ address: long }) })),
    ).resolves.toMatchObject({ booking: 'recorded' });
    const [clipped] = await bookingRows();
    expect(clipped).toMatchObject({ location: 'the Leisure Centre', address: null });
  });

  it('moves the address with the place on a re-sent receipt, and keeps it when the new one names no place', async () => {
    const draft = bookingDraft({ ...DRAFT_INPUT, address: '450 Example Road' });
    if (!draft.ok) throw new Error('fixture lost its draft');
    const record = async (messageId: string, over: Partial<typeof draft.draft>) =>
      recordActivityBooking(db.database, {
        familyId: family.familyId,
        parentUserId: family.parentUserId,
        integrationId: INTEGRATION,
        messageId,
        channelMessageId: await sentAlertRow(),
        draft: { ...draft.draft, ...over },
      });

    await expect(record('m-a', {})).resolves.toMatchObject({ outcome: 'recorded' });
    // A receipt with no place says nothing about where: the place and its address stay.
    await expect(record('m-b', { location: null, address: null })).resolves.toMatchObject({
      outcome: 'refreshed',
    });
    expect(await bookingRows()).toMatchObject([
      { location: 'the Leisure Centre', address: '450 Example Road' },
    ]);
    // A new place with no address: the old street belongs to the old place, so it goes.
    await expect(record('m-c', { location: 'Pool 2', address: null })).resolves.toMatchObject({
      outcome: 'refreshed',
    });
    expect(await bookingRows()).toMatchObject([{ location: 'Pool 2', address: null }]);
    await expect(
      record('m-d', { location: 'North pool', address: '9 Sample Street' }),
    ).resolves.toMatchObject({ outcome: 'refreshed' });
    expect(await bookingRows()).toMatchObject([
      { location: 'North pool', address: '9 Sample Street' },
    ]);
  });

  it('is idempotent on (connection, message): a re-fired sweep records nothing twice', async () => {
    const draft = bookingDraft(DRAFT_INPUT);
    if (!draft.ok) throw new Error('fixture lost its draft');
    const channelMessageId = await sentAlertRow();

    const first = await recordActivityBooking(db.database, {
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      integrationId: INTEGRATION,
      messageId: 'm1',
      channelMessageId,
      draft: draft.draft,
    });
    expect(first.outcome).toBe('recorded');

    const second = await recordActivityBooking(db.database, {
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      integrationId: INTEGRATION,
      messageId: 'm1',
      channelMessageId,
      draft: { ...draft.draft, title: 'A DIFFERENT TITLE' },
    });
    expect(second).toEqual({ outcome: 'already_recorded', bookingId: null, closed: null });

    const rows = await bookingRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.title).toBe('Swim Level 2');
  });

  it('updates a re-sent receipt instead of inserting a second class', async () => {
    const draft = bookingDraft(DRAFT_INPUT);
    if (!draft.ok) throw new Error('fixture lost its draft');
    const channelMessageId = await sentAlertRow();
    const again = await sentAlertRow();

    const first = await recordActivityBooking(db.database, {
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      integrationId: INTEGRATION,
      messageId: 'm-invoice',
      channelMessageId,
      draft: draft.draft,
    });
    expect(first.outcome).toBe('recorded');

    // Same class, same UTC day, a later clock time, the title cased differently.
    // A second row here is a second follow-up and a second family in the count.
    const second = await recordActivityBooking(db.database, {
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      integrationId: INTEGRATION,
      messageId: 'm-receipt',
      channelMessageId: again,
      draft: {
        ...draft.draft,
        title: 'swim LEVEL 2',
        firstSessionAt: new Date('2026-09-26T13:30:00.000Z'),
        location: 'pool 2',
      },
    });
    expect(second).toEqual({ outcome: 'refreshed', bookingId: first.bookingId, closed: null });

    // A weekday abbreviation is the same class, not a second one.
    const abbrev = bookingDraft({
      ...DRAFT_INPUT,
      title: 'Parent and Tot Tuesday',
      event: { ...DRAFT_INPUT.event, title: 'Parent and Tot Tuesday' },
    });
    if (!abbrev.ok) throw new Error('fixture lost its draft');
    const abbrevRow = await recordActivityBooking(db.database, {
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      integrationId: INTEGRATION,
      messageId: 'm-tot',
      channelMessageId: await sentAlertRow(),
      draft: abbrev.draft,
    });
    expect(abbrevRow.outcome).toBe('recorded');
    const abbrevAgain = await recordActivityBooking(db.database, {
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      integrationId: INTEGRATION,
      messageId: 'm-tot-2',
      channelMessageId: await sentAlertRow(),
      draft: { ...abbrev.draft, title: 'Parent and Tot (Tues)' },
    });
    expect(abbrevAgain).toEqual({
      outcome: 'refreshed',
      bookingId: abbrevRow.bookingId,
      closed: null,
    });

    const rows = await bookingRows();
    expect(rows).toHaveLength(2);
    const swim = rows.find((row) => row.title === 'Swim Level 2');
    // The first receipt stays the identity the calendar YES looks up, and the
    // first instant stays the session the count is read on.
    expect(swim).toMatchObject({
      messageId: 'm-invoice',
      title: 'Swim Level 2',
      firstSessionAt: new Date(FIRST_SESSION),
      location: 'pool 2',
    });
    expect(swim?.dedupeKey).toBe('recreation.brookfield.example.ca|swim level 2|2026-09-26');

    const window = {
      floor: new Date('2026-09-21T13:00:00.000Z'),
      latest: new Date('2026-09-27T13:00:00.000Z'),
    };
    const due = await readDueBookings(db.database, family.familyId, window);
    expect(due.map((row) => row.title).sort()).toEqual(['Parent and Tot Tuesday', 'Swim Level 2']);
  });

  it('still records a different class, and a different day, as their own rows', async () => {
    const draft = bookingDraft(DRAFT_INPUT);
    if (!draft.ok) throw new Error('fixture lost its draft');
    const channelMessageId = await sentAlertRow();
    const base = {
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      integrationId: INTEGRATION,
      channelMessageId,
      draft: draft.draft,
    };
    await recordActivityBooking(db.database, { ...base, messageId: 'm1' });
    await recordActivityBooking(db.database, {
      ...base,
      messageId: 'm2',
      channelMessageId: await sentAlertRow(),
      draft: { ...draft.draft, title: 'Skating Level 1' },
    });
    await recordActivityBooking(db.database, {
      ...base,
      messageId: 'm3',
      channelMessageId: await sentAlertRow(),
      draft: { ...draft.draft, firstSessionAt: new Date('2026-09-27T13:00:00.000Z') },
    });
    await expect(bookingRows()).resolves.toHaveLength(3);
  });

  it('writes NO row for a 13+ child, and the same email for a 5-year-old DOES write one', async () => {
    // The positive control is the test. A 13+ child's title has already been genericised
    // by the pipeline, so recording it would let a follow-up ask about a teen's activity
    // four days later on the strength of a title Hale deliberately erased (rule #1).
    const teen = harness({ classification: classified({ teenContent: true }) });
    await expect(alert(teen)).resolves.toEqual({
      alert: 'sent',
      booking: 'teen_content',
      going: null,
    });
    await expect(bookingRows()).resolves.toHaveLength(0);

    const young = harness();
    await expect(alert(young, 'm2')).resolves.toEqual({
      alert: 'sent',
      booking: 'recorded',
      going: 'going_dark',
    });
    await expect(bookingRows()).resolves.toHaveLength(1);
  });

  it('records booked_dark with the flag off, and the text is the new_event one', async () => {
    // 'true\n' is what `vercel env add` from a piped echo stores, and a truthiness check
    // would read it as ON.
    vi.stubEnv('BOOKED_DETECTION_ENABLED', 'true\n');
    const h = harness();
    await expect(alert(h)).resolves.toEqual({ alert: 'sent', booking: 'booked_dark', going: null });
    await expect(bookingRows()).resolves.toHaveLength(0);
    expect(h.writer.seen[0]?.offer).toBe('add_to_week');
    expect(h.writer.seen[0]?.email.kind).toBe('new_event');
  });

  it('counts a booking that never reached the decision as null, not as a refusal', async () => {
    // "the alert never got that far" and "the booking was refused" are two facts, and a
    // bucket that means both is the counter rule #11 exists to prevent.
    vi.stubEnv('F14_ENABLED', 'false');
    await expect(alert(harness())).resolves.toEqual({ alert: 'dark', booking: null, going: null });
  });
});

describe('record_failed', () => {
  it('still threads and still audits: the text went out, and the receipts for it must too', async () => {
    // Rev 1 put the write inside the sweep's `alert_failed` boundary, which made this
    // outcome unreachable AND skipped the thread and the alert's own audit - leaving a
    // parent's thread the coach reads a reply to with nothing above it.
    const h = harness();
    // A PROXY and not a spread: the Drizzle handle's methods live on its prototype, so
    // `{ ...db.database }` loses `select` and the run dies before the send.
    const broken = new Proxy(db.database, {
      get(target, prop, receiver) {
        if (prop === 'insert') {
          return (table: unknown) => {
            if (table === schema.activityBookings) throw new Error('booking insert exploded');
            return target.insert(table as Parameters<typeof target.insert>[0]);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    await expect(
      alertParentForEmail(
        broken,
        {
          familyId: family.familyId,
          parentUserId: family.parentUserId,
          integrationId: INTEGRATION,
          messageId: 'm1',
          threadId: 't-m1',
          labelIds: ['INBOX'],
          envelope: ENVELOPE,
          timeZone: 'America/Toronto',
          now: NOW,
        },
        h.ports,
      ),
    ).resolves.toEqual({ alert: 'sent', booking: 'record_failed', going: 'going_dark' });

    await expect(bookingRows()).resolves.toHaveLength(0);
    expect(h.threaded).toHaveLength(1);
    const audit = await auditRows();
    expect(audit.filter((row) => row.actionTaken === 'email_alert_sent')).toHaveLength(1);
    expect(audit.filter((row) => row.actionTaken === 'activity_booking_recorded')).toHaveLength(0);
  });
  it('is the BOOKING write and never the audit: a row that exists is never reported as missing', async () => {
    // `record_failed` says, in its own definition, "the text went, the row did not", and
    // the console line says the ask will not happen. Both are lies if what threw was the
    // audit insert AFTER the row landed - the ask WILL happen, off a booking the summary
    // counted as absent. So the audit sits outside the booking's catch and a failure
    // there propagates, exactly as the alert's own audit row already does.
    const brokenAudit = new Proxy(db.database, {
      get(target, prop, receiver) {
        if (prop !== 'insert') return Reflect.get(target, prop, receiver);
        return (table: unknown) => {
          const builder = target.insert(table as Parameters<typeof target.insert>[0]);
          if (table !== schema.auditLog) return builder;
          return new Proxy(builder, {
            get(inner, key, innerReceiver) {
              if (key !== 'values') return Reflect.get(inner, key, innerReceiver);
              return (row: { actionTaken?: string }) => {
                if (row.actionTaken === 'activity_booking_recorded') {
                  throw new Error('audit insert exploded');
                }
                return (inner as typeof builder).values(
                  row as Parameters<typeof builder.values>[0],
                );
              };
            },
          });
        };
      },
    });

    const h = harness();
    await expect(
      alertParentForEmail(
        brokenAudit,
        {
          familyId: family.familyId,
          parentUserId: family.parentUserId,
          integrationId: INTEGRATION,
          messageId: 'm1',
          threadId: 't-m1',
          labelIds: ['INBOX'],
          envelope: ENVELOPE,
          timeZone: 'America/Toronto',
          now: NOW,
        },
        h.ports,
      ),
    ).rejects.toThrow('audit insert exploded');

    // THE FAR-SIDE ARTIFACT: the row is there. Reporting `record_failed` here would have
    // been a counter saying the opposite of the table.
    await expect(bookingRows()).resolves.toHaveLength(1);
  });
});

describe('the offer that must not be made twice', () => {
  it('sends NOTHING for a class already on the calendar, and still stamps the booking with it', async () => {
    // Through the REAL `loadCorrelationCandidates` and the REAL `correlateExtraction`:
    // the family said YES to the September announcement two weeks ago, the receipt
    // arrives now, and a second offer would place a second copy of one Saturday.
    const [event] = await db.database
      .insert(schema.familyEvents)
      .values({
        familyId: family.familyId,
        title: 'Swim lessons',
        startsAt: new Date(FIRST_SESSION),
        source: 'parent',
      })
      .returning({ id: schema.familyEvents.id });
    if (!event) throw new Error('fixture lost its event');

    const h = harness({ correlate: true });
    await expect(alert(h)).resolves.toEqual({
      alert: 'already_on_calendar',
      booking: 'recorded',
      going: null,
    });

    // The family already holds it: a second text about it is the duplicate, and the
    // receipt is still evidence the booking row is written from.
    expect(h.writer.seen).toEqual([]);
    expect(h.transport.sent).toEqual([]);
    await expect(offerRows()).resolves.toHaveLength(0);
    const rows = await bookingRows();
    expect(rows[0]?.eventId).toBe(event.id);
  });

  it('DOES offer a genuinely new class - the positive control for the suppression above', async () => {
    // Same path, same loader, nothing on the calendar: the offer this ticket exists to
    // make still gets made. This is the direction the `loadCorrelationCandidates`
    // mutation breaks - widen that loader to include watched spots and a family's own
    // watch suppresses the offer it was watching FOR.
    //
    // THE WATCH EXPIRES THE DAY AFTER THE FIRST SESSION, and that instant is the whole
    // reason this mutation has teeth. `watched_spots` carries no session time, so a
    // widened loader can only anchor a watch at its `expires_at` - and an expiry six weeks
    // out is rejected by correlate.ts's 30-hour window before the title is ever compared,
    // which leaves the mutation GREEN for a reason that has nothing to do with the loader.
    // Inside the window, the widening does what the landmine says it does and this test
    // goes red.
    await db.database.insert(schema.watchedSpots).values({
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      label: 'Swim Level 2',
      sourceUrl: 'https://recreation.brookfield.example.ca/course/swim-level-2',
      createdFrom: 'test',
      expiresAt: new Date('2026-09-27T13:00:00.000Z'),
    });

    const h = harness({ correlate: true });
    await expect(alert(h)).resolves.toEqual({
      alert: 'sent',
      booking: 'recorded',
      going: 'going_dark',
    });

    expect(h.writer.seen[0]?.offer).toBe('add_to_calendar');
    expect(h.transport.sent[0]?.body).toContain('?');
    await expect(offerRows()).resolves.toHaveLength(1);
    const rows = await bookingRows();
    expect(rows[0]?.eventId).toBeNull();
  });
});

describe('stampBookingEvent', () => {
  it('stamps the placed event onto the booking born from the same email, once', async () => {
    const h = harness();
    await expect(alert(h)).resolves.toEqual({
      alert: 'sent',
      booking: 'recorded',
      going: 'going_dark',
    });
    const eventId = randomUUID();

    await expect(
      stampBookingEvent(db.database, { integrationId: INTEGRATION, messageId: 'm1', eventId }),
    ).resolves.toBe('stamped');
    await expect(bookingRows().then((r) => r[0]?.eventId)).resolves.toBe(eventId);

    // A NO leaves it alone: there is no second call, and the booking stays alive either
    // way — the parent went to the class whatever they wanted on their calendar.
    await expect(
      stampBookingEvent(db.database, {
        integrationId: INTEGRATION,
        messageId: 'never-seen',
        eventId: randomUUID(),
      }),
    ).resolves.toBe('no_booking');
    await expect(bookingRows()).resolves.toHaveLength(1);
  });
});

describe('readDueBookings', () => {
  const WINDOW = {
    floor: new Date('2026-09-21T13:00:00.000Z'),
    latest: new Date('2026-09-27T13:00:00.000Z'),
  };

  async function seedBooking(over: { firstSessionAt?: Date; eventId?: string | null } = {}) {
    const channelMessageId = await sentAlertRow();
    const [row] = await db.database
      .insert(schema.activityBookings)
      .values({
        familyId: family.familyId,
        parentUserId: family.parentUserId,
        integrationId: INTEGRATION,
        messageId: randomUUID(),
        providerHost: 'recreation.brookfield.example.ca',
        title: 'Swim Level 2',
        firstSessionAt: over.firstSessionAt ?? new Date(FIRST_SESSION),
        eventId: over.eventId ?? null,
        channelMessageId,
      })
      .returning({ id: schema.activityBookings.id });
    if (!row) throw new Error('seedBooking: insert returned no row');
    return row.id;
  }

  async function seedEvent(source: 'placement' | 'parent') {
    const [row] = await db.database
      .insert(schema.familyEvents)
      .values({
        familyId: family.familyId,
        title: 'Swim Level 2',
        startsAt: new Date(FIRST_SESSION),
        source,
      })
      .returning({ id: schema.familyEvents.id });
    if (!row) throw new Error('seedEvent: insert returned no row');
    return row.id;
  }

  it('returns an unmatched booking inside the window, and nothing outside it', async () => {
    const inside = await seedBooking();
    await seedBooking({ firstSessionAt: new Date('2026-10-20T13:00:00.000Z') });

    const due = await readDueBookings(db.database, family.familyId, WINDOW);
    expect(due.map((row) => row.bookingId)).toEqual([inside]);
    expect(due[0]).toMatchObject({
      parentUserId: family.parentUserId,
      title: 'Swim Level 2',
      firstSessionAt: new Date(FIRST_SESSION),
    });
  });

  it('defers to the placement reader, and only for a placement', async () => {
    // BOTH branches, because the naive `event_id IS NOT NULL` exclusion passes the first
    // and silently drops the second: a booking whose YES placed a source='parent' row is
    // INVISIBLE to `readDueActivities`, which filters source='placement'.
    await seedBooking({ eventId: await seedEvent('placement') });
    const parentPlaced = await seedBooking({ eventId: await seedEvent('parent') });

    const due = await readDueBookings(db.database, family.familyId, WINDOW);
    expect(due.map((row) => row.bookingId)).toEqual([parentPlaced]);
  });

  it('asks once when two legacy rows are the same class', async () => {
    // Written the way a pair of receipts was written before the dedupe key: two
    // message ids, no stored key, titles that differ by a weekday abbreviation
    // and a clock time on the same UTC day.
    const firstChannel = await sentAlertRow();
    const secondChannel = await sentAlertRow();
    await db.database.insert(schema.activityBookings).values([
      {
        familyId: family.familyId,
        parentUserId: family.parentUserId,
        integrationId: INTEGRATION,
        messageId: randomUUID(),
        providerHost: 'recreation.brookfield.example.ca',
        title: 'Swim Level 2 Tuesday',
        firstSessionAt: new Date(FIRST_SESSION),
        channelMessageId: firstChannel,
      },
      {
        familyId: family.familyId,
        parentUserId: family.parentUserId,
        integrationId: INTEGRATION,
        messageId: randomUUID(),
        providerHost: 'recreation.brookfield.example.ca',
        title: 'Swim Level 2 (Tues)',
        firstSessionAt: new Date('2026-09-26T13:30:00.000Z'),
        channelMessageId: secondChannel,
      },
    ]);

    const due = await readDueBookings(db.database, family.familyId, WINDOW);
    expect(due).toHaveLength(1);
    expect(due[0]?.title).toBe('Swim Level 2 Tuesday');
  });

  it('never reaches another family', async () => {
    await seedBooking();
    const other = await seedFamily(db.database, 'Other Family');
    await expect(readDueBookings(db.database, other.familyId, WINDOW)).resolves.toEqual([]);
  });
});

/** The outbound row an alert would have claimed — NOT NULL on the booking, so every row
 * seeded here hangs off a text that actually went out. */
async function sentAlertRow(): Promise<string> {
  const [row] = await db.database
    .insert(schema.channelMessages)
    .values({
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      channel: 'sms',
      direction: 'out',
      category: 'email_alert',
      templateKey: 'connector:email_alert',
      status: 'queued',
      sentAt: NOW,
    })
    .returning({ id: schema.channelMessages.id });
  if (!row) throw new Error('sentAlertRow: insert returned no row');
  return row.id;
}

describe('migration 0214', () => {
  let old: TestDb;

  beforeAll(async () => {
    // 0214 is the next file after this name. The column is not added here.
    old = await createTestDb('0213_parent_proactive_language.sql');
  });

  afterAll(async () => {
    await old.close();
  });

  it('applies twice and leaves one nullable text address column', async () => {
    const column = () =>
      old.client.query<{ data_type: string; is_nullable: string }>(
        "SELECT data_type, is_nullable FROM information_schema.columns WHERE table_name = 'activity_bookings' AND column_name = 'address'",
      );
    expect((await column()).rows).toEqual([]);
    await old.applyMigration('0214_activity_bookings_address.sql');
    await expect(old.applyMigration('0214_activity_bookings_address.sql')).resolves.toBeUndefined();
    expect((await column()).rows).toEqual([{ data_type: 'text', is_nullable: 'YES' }]);
  });
});
