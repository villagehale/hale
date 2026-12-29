import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { type TestDb, createTestDb } from '~/lib/testing/pglite';
import { runDeletionSweep } from './delete';
import {
  INTAKE_CONTENT_REDACTED,
  type MessageRetentionSummary,
  PENDING_ASK_READ_LEASE_MS,
  sweepMessageRetention,
} from './message-retention';

/**
 * Twelve-month message retention against the real DDL. A message older than
 * 365 days loses its content, one at 364 days keeps it, a group sender who
 * never became a user is covered, and a run stops at the batch cap.
 */

const NOW = new Date('2026-10-07T15:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;

function ago(days: number): Date {
  return new Date(NOW.getTime() - days * DAY_MS);
}

const ZEROS: MessageRetentionSummary = {
  channelMessagesRedacted: 0,
  pendingAsksDeleted: 0,
  messagesDeleted: 0,
  chatAttachmentsDeleted: 0,
  intakeSessionsRedacted: 0,
  emailForwardsDeleted: 0,
  forwardAsksRedacted: 0,
  consentEvidenceRedacted: 0,
  checkInNotesDeleted: 0,
  eventPayloadsRedacted: 0,
  actionPayloadsRedacted: 0,
};

let db: TestDb;
let households = 0;

beforeAll(async () => {
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
});

afterEach(async () => {
  await db.exec('truncate table sms_intake_sessions, families, users cascade');
});

async function seedFamily() {
  households += 1;
  const [family] = await db.database
    .insert(schema.families)
    .values({ displayName: `Household ${households}`, provinceOrState: 'ON' })
    .returning({ id: schema.families.id });
  const [parent] = await db.database
    .insert(schema.users)
    .values({ externalAuthId: `google_retention_${households}` })
    .returning({ id: schema.users.id });
  const familyId = family?.id as string;
  const parentUserId = parent?.id as string;
  await db.database.insert(schema.familyMembers).values({
    familyId,
    userId: parentUserId,
    role: 'primary_parent',
  });
  return { familyId, parentUserId };
}

async function channelMessage(input: {
  familyId: string;
  parentUserId: string;
  body: string | null;
  createdAt: Date;
}) {
  const [row] = await db.database
    .insert(schema.channelMessages)
    .values({
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      channel: 'sms',
      direction: 'in',
      category: 'reply',
      status: 'delivered',
      body: input.body,
      createdAt: input.createdAt,
    })
    .returning({ id: schema.channelMessages.id });
  return row?.id as string;
}

describe('sweepMessageRetention', () => {
  it('removes message content older than 365 days and keeps a message at 364 days', async () => {
    const { familyId, parentUserId } = await seedFamily();
    const removeObject = vi.fn(async (_path: string) => {});

    const oldChannelId = await channelMessage({
      familyId,
      parentUserId,
      body: 'the old inbound text',
      createdAt: ago(366),
    });
    const youngChannelId = await channelMessage({
      familyId,
      parentUserId,
      body: 'the recent inbound text',
      createdAt: ago(364),
    });
    await db.database.insert(schema.activityBookings).values({
      familyId,
      parentUserId,
      integrationId: '11111111-1111-4111-8111-111111111111',
      messageId: 'provider-msg-old',
      providerHost: 'recreation.example.ca',
      title: 'Swim',
      firstSessionAt: ago(300),
      channelMessageId: oldChannelId,
    });

    const [conversation] = await db.database
      .insert(schema.conversations)
      .values({ familyId })
      .returning({ id: schema.conversations.id });
    const conversationId = conversation?.id as string;
    const [oldTurn] = await db.database
      .insert(schema.messages)
      .values({
        conversationId,
        role: 'user',
        content: 'delete this transcript',
        createdAt: ago(366),
      })
      .returning({ id: schema.messages.id });
    await db.database.insert(schema.messages).values({
      conversationId,
      role: 'user',
      content: 'keep this transcript',
      createdAt: ago(364),
    });
    const oldAttachmentPath = `chat/${familyId}/old-file`;
    await db.database.insert(schema.chatAttachments).values({
      familyId,
      conversationId,
      messageId: oldTurn?.id as string,
      storagePath: oldAttachmentPath,
      mime: 'image/jpeg',
      sizeBytes: 12,
      originalName: 'rash.jpg',
      createdAt: ago(366),
    });
    const youngAttachmentPath = `chat/${familyId}/young-file`;
    await db.database.insert(schema.chatAttachments).values({
      familyId,
      storagePath: youngAttachmentPath,
      mime: 'application/pdf',
      sizeBytes: 8,
      originalName: 'keep.pdf',
      createdAt: ago(364),
    });
    const unlinkedOldPath = `chat/${familyId}/unlinked-old`;
    await db.database.insert(schema.chatAttachments).values({
      familyId,
      storagePath: unlinkedOldPath,
      mime: 'image/png',
      sizeBytes: 4,
      originalName: 'stranger.png',
      createdAt: ago(400),
    });

    await db.database.insert(schema.events).values([
      {
        familyId,
        source: 'gmail',
        eventType: 'message.received',
        payload: { body: 'old email body', from: 'school@example.com', kind: 'email' },
        dedupHash: 'old-event',
        receivedAt: ago(366),
      },
      {
        familyId,
        source: 'gmail',
        eventType: 'message.received',
        payload: { body: 'recent email body', kind: 'email' },
        dedupHash: 'young-event',
        receivedAt: ago(364),
      },
    ]);
    const [oldEvent] = await db.database
      .select({ id: schema.events.id })
      .from(schema.events)
      .where(eq(schema.events.dedupHash, 'old-event'));
    const [youngEvent] = await db.database
      .select({ id: schema.events.id })
      .from(schema.events)
      .where(eq(schema.events.dedupHash, 'young-event'));
    await db.database.insert(schema.actions).values([
      {
        eventId: oldEvent?.id as string,
        familyId,
        actionType: 'send_email',
        payload: { body: 'drafted old reply', slot: 'tuesday' },
        executorResult: { to: 'school@example.com', status: 'sent' },
        draftedAt: ago(366),
      },
      {
        eventId: youngEvent?.id as string,
        familyId,
        actionType: 'send_email',
        payload: { body: 'drafted recent reply', slot: 'wednesday' },
        draftedAt: ago(364),
      },
    ]);

    await db.database.insert(schema.familyForwardSenders).values([
      {
        familyId,
        senderDomain: 'old.example.com',
        ref: 'aaaa1111',
        askBody: 'May Hale read mail from old.example.com?',
        state: 'pending',
        createdAt: ago(366),
      },
      {
        familyId,
        senderDomain: 'young.example.com',
        ref: 'bbbb2222',
        askBody: 'May Hale read mail from young.example.com?',
        state: 'pending',
        createdAt: ago(364),
      },
    ]);
    const senders = await db.database
      .select({
        id: schema.familyForwardSenders.id,
        domain: schema.familyForwardSenders.senderDomain,
      })
      .from(schema.familyForwardSenders);
    const oldSender = senders.find((row) => row.domain === 'old.example.com');
    const youngSender = senders.find((row) => row.domain === 'young.example.com');
    await db.database.insert(schema.emailForwardsPending).values([
      {
        familyId,
        senderId: oldSender?.id as string,
        providerMessageId: 'old-forward',
        originalFrom: 'office@old.example.com',
        subject: 'picture day',
        rawBody: 'bring a smile',
        receivedAt: ago(366),
        createdAt: ago(366),
      },
      {
        familyId,
        senderId: youngSender?.id as string,
        providerMessageId: 'young-forward',
        originalFrom: 'office@young.example.com',
        subject: 'next week',
        rawBody: 'still relevant',
        receivedAt: ago(364),
        createdAt: ago(364),
      },
    ]);

    await db.database.insert(schema.consentRecords).values([
      {
        userId: parentUserId,
        familyId,
        consentType: 'sms_service_messages',
        granted: true,
        policyVersion: '2026-01',
        grantedAt: ago(366),
        evidence: {
          verbatimReply: "I'm his grandma",
          interpretation: 'caregiver',
          channel: 'imessage',
        },
      },
      {
        userId: parentUserId,
        familyId,
        consentType: 'proactive_watch',
        granted: true,
        policyVersion: '2026-01',
        grantedAt: ago(364),
        evidence: {
          verbatimReply: 'yes keep watching',
          interpretation: 'granted',
          channel: 'sms',
        },
      },
    ]);

    const oldNoteSource = await channelMessage({
      familyId,
      parentUserId,
      body: 'note source old',
      createdAt: ago(366),
    });
    const youngNoteSource = await channelMessage({
      familyId,
      parentUserId,
      body: 'note source recent',
      createdAt: ago(364),
    });
    await db.database.insert(schema.familyCheckInNotes).values([
      {
        familyId,
        parentUserId,
        sourceMessageId: oldNoteSource,
        notedOn: '2025-01-01',
        note: 'she hated the dentist',
        expiresAt: ago(300),
        createdAt: ago(366),
      },
      {
        familyId,
        parentUserId,
        sourceMessageId: youngNoteSource,
        notedOn: '2026-09-01',
        note: 'good day at the park',
        expiresAt: new Date(NOW.getTime() + DAY_MS),
        createdAt: ago(364),
      },
    ]);

    const first = await sweepMessageRetention(db.database, NOW, { removeObject });

    expect(first).toEqual({
      ...ZEROS,
      channelMessagesRedacted: 2,
      messagesDeleted: 1,
      chatAttachmentsDeleted: 2,
      emailForwardsDeleted: 1,
      forwardAsksRedacted: 1,
      consentEvidenceRedacted: 1,
      checkInNotesDeleted: 1,
      eventPayloadsRedacted: 1,
      actionPayloadsRedacted: 1,
    });

    const channels = await db.database
      .select({ id: schema.channelMessages.id, body: schema.channelMessages.body })
      .from(schema.channelMessages);
    expect(channels.find((row) => row.id === oldChannelId)?.body).toBeNull();
    expect(channels.find((row) => row.id === youngChannelId)?.body).toBe('the recent inbound text');
    expect(channels.find((row) => row.id === youngNoteSource)?.body).toBe('note source recent');

    const bookings = await db.database
      .select({ channelMessageId: schema.activityBookings.channelMessageId })
      .from(schema.activityBookings);
    expect(bookings).toEqual([{ channelMessageId: oldChannelId }]);

    const turns = await db.database
      .select({ content: schema.messages.content })
      .from(schema.messages);
    expect(turns).toEqual([{ content: 'keep this transcript' }]);

    const files = await db.database
      .select({
        storagePath: schema.chatAttachments.storagePath,
        originalName: schema.chatAttachments.originalName,
      })
      .from(schema.chatAttachments);
    expect(files).toEqual([{ storagePath: youngAttachmentPath, originalName: 'keep.pdf' }]);
    expect(removeObject.mock.calls.map((call) => call[0]).sort()).toEqual(
      [oldAttachmentPath, unlinkedOldPath].sort(),
    );

    const events = await db.database
      .select({ payload: schema.events.payload, dedupHash: schema.events.dedupHash })
      .from(schema.events);
    expect(events.find((row) => row.dedupHash === 'old-event')?.payload).toEqual({ kind: 'email' });
    expect(events.find((row) => row.dedupHash === 'young-event')?.payload).toEqual({
      body: 'recent email body',
      kind: 'email',
    });

    const actions = await db.database
      .select({
        payload: schema.actions.payload,
        executorResult: schema.actions.executorResult,
        draftedAt: schema.actions.draftedAt,
      })
      .from(schema.actions);
    const oldAction = actions.find((row) => row.draftedAt.getTime() === ago(366).getTime());
    const youngAction = actions.find((row) => row.draftedAt.getTime() === ago(364).getTime());
    expect(oldAction?.payload).toEqual({ slot: 'tuesday' });
    expect(oldAction?.executorResult).toEqual({ status: 'sent' });
    expect(youngAction?.payload).toEqual({
      body: 'drafted recent reply',
      slot: 'wednesday',
    });

    const asks = await db.database
      .select({
        domain: schema.familyForwardSenders.senderDomain,
        askBody: schema.familyForwardSenders.askBody,
        state: schema.familyForwardSenders.state,
      })
      .from(schema.familyForwardSenders);
    expect(asks.find((row) => row.domain === 'old.example.com')).toMatchObject({
      askBody: null,
      state: 'pending',
    });
    expect(asks.find((row) => row.domain === 'young.example.com')?.askBody).toBe(
      'May Hale read mail from young.example.com?',
    );

    const forwards = await db.database
      .select({
        rawBody: schema.emailForwardsPending.rawBody,
        originalFrom: schema.emailForwardsPending.originalFrom,
      })
      .from(schema.emailForwardsPending);
    expect(forwards).toEqual([
      { rawBody: 'still relevant', originalFrom: 'office@young.example.com' },
    ]);

    const consents = await db.database
      .select({
        consentType: schema.consentRecords.consentType,
        granted: schema.consentRecords.granted,
        evidence: schema.consentRecords.evidence,
      })
      .from(schema.consentRecords);
    expect(consents.find((row) => row.consentType === 'sms_service_messages')).toEqual({
      consentType: 'sms_service_messages',
      granted: true,
      evidence: { interpretation: 'caregiver', channel: 'imessage' },
    });
    expect(consents.find((row) => row.consentType === 'proactive_watch')?.evidence).toEqual({
      verbatimReply: 'yes keep watching',
      interpretation: 'granted',
      channel: 'sms',
    });

    const notes = await db.database
      .select({ note: schema.familyCheckInNotes.note })
      .from(schema.familyCheckInNotes);
    expect(notes).toEqual([{ note: 'good day at the park' }]);

    const second = await sweepMessageRetention(db.database, NOW, { removeObject });
    expect(second).toEqual(ZEROS);
    expect(removeObject).toHaveBeenCalledTimes(2);
  });

  /**
   * A general answer that asked "which city?" keeps the question it was working on beside
   * its own OUTBOUND row, in a table of its own (migration 0167). It is de-identified, and
   * it is still a question a parent asked, so the same clock deletes it. The reply's row
   * stays: `body` was never there to clear.
   */
  it('deletes the question a reply left open after 365 days, and keeps one at 364 days', async () => {
    // Each question is put to a parent of its own, so each is still the last thing Hale
    // sent them and only its age can be what takes it.
    const openQuestion = async (askedAt: Date, missing?: string) => {
      const { familyId, parentUserId } = await seedFamily();
      const [row] = await db.database
        .insert(schema.channelMessages)
        .values({
          familyId,
          parentUserId,
          channel: 'sms',
          direction: 'out',
          category: 'reply',
          status: 'delivered',
          body: null,
          createdAt: askedAt,
        })
        .returning({ id: schema.channelMessages.id });
      const channelMessageId = row?.id as string;
      await db.database.insert(schema.channelPendingAsks).values({
        channelMessageId,
        familyId,
        question: 'hows the weather tomorrow',
        ...(missing === undefined ? {} : { missing }),
        createdAt: askedAt,
      });
      return channelMessageId;
    };
    // One with both fields, and one that was missing nothing: each is a question kept.
    await openQuestion(ago(366), 'which city');
    await openQuestion(ago(366));
    const youngId = await openQuestion(ago(364), 'which city');
    const kept = () =>
      db.database
        .select({
          id: schema.channelPendingAsks.channelMessageId,
          question: schema.channelPendingAsks.question,
          missing: schema.channelPendingAsks.missing,
        })
        .from(schema.channelPendingAsks);

    const summary = await sweepMessageRetention(db.database, NOW, {
      removeObject: async () => {},
    });

    expect(summary).toEqual({ ...ZEROS, pendingAsksDeleted: 2 });
    expect(await kept()).toEqual([
      { id: youngId, question: 'hows the weather tomorrow', missing: 'which city' },
    ]);
    // The three replies are still on the ledger: only their questions went.
    expect(
      await db.database.select({ id: schema.channelMessages.id }).from(schema.channelMessages),
    ).toHaveLength(3);
    // A second run finds nothing left to do.
    expect(await sweepMessageRetention(db.database, NOW, { removeObject: async () => {} })).toEqual(
      ZEROS,
    );
  });

  /**
   * Sloane's finding 3 on `e8a0caff`. A question is open only while its reply is Hale's
   * last word to that parent, and the router deletes it when it next replies. A newer
   * word from any other sender (a reminder, a nudge) closes it for the reader just the
   * same, and leaves the row. So the hourly sweep deletes every question that is no
   * longer the latest thing Hale sent that parent, by the reader's own rule.
   */
  it('deletes a question once it is no longer the last thing Hale sent that parent', async () => {
    const MINUTE_MS = 60 * 1000;
    const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * MINUTE_MS);
    const outbound = async (
      to: { familyId: string; parentUserId: string },
      sentAt: Date,
      row: { category?: 'reply' | 'nudge' | 'reminder'; status?: 'sent' | 'failed' } = {},
    ) => {
      const [sent] = await db.database
        .insert(schema.channelMessages)
        .values({
          ...to,
          channel: 'sms',
          direction: 'out',
          category: row.category ?? 'reply',
          status: row.status ?? 'sent',
          createdAt: sentAt,
        })
        .returning({ id: schema.channelMessages.id });
      return sent?.id as string;
    };
    const asked = async (
      to: { familyId: string; parentUserId: string },
      status: 'sent' | 'failed' = 'sent',
    ) => {
      const channelMessageId = await outbound(to, minutesAgo(30), { status });
      await db.database.insert(schema.channelPendingAsks).values({
        channelMessageId,
        familyId: to.familyId,
        question: 'hows the weather tomorrow',
        missing: 'which city',
      });
      return channelMessageId;
    };

    // Closed: a nudge went out after the ask, and nothing came through the router.
    const nudged = await seedFamily();
    await asked(nudged);
    await outbound(nudged, minutesAgo(10), { category: 'nudge' });
    // Closed: the reply that asked never reached a phone, so it is nobody's last word.
    const undelivered = await seedFamily();
    await asked(undelivered, 'failed');

    // Open: still the last thing Hale sent them.
    const waiting = await seedFamily();
    const stillOpen = await asked(waiting);
    // Open: what followed did not reach a phone, so the ask is still the last word.
    const failedSince = await seedFamily();
    const openAfterFailure = await asked(failedSince);
    await outbound(failedSince, minutesAgo(10), { category: 'reminder', status: 'failed' });
    // Open: the parent has texted since, and Hale has not.
    const texted = await seedFamily();
    const openAfterText = await asked(texted);
    await channelMessage({ ...texted, body: 'Maplewood', createdAt: minutesAgo(5) });
    // Open: the newer word went to the other parent of the same household.
    const household = await seedFamily();
    const openForOne = await asked(household);
    const [partner] = await db.database
      .insert(schema.users)
      .values({ externalAuthId: 'google_retention_partner' })
      .returning({ id: schema.users.id });
    await outbound(
      { familyId: household.familyId, parentUserId: partner?.id as string },
      minutesAgo(10),
      { category: 'reminder' },
    );

    // Open: the newer word went to the same person in another household they belong to.
    const twoHomes = await seedFamily();
    const openInOne = await asked(twoHomes);
    const other = await seedFamily();
    await db.database
      .insert(schema.familyMembers)
      .values({ familyId: other.familyId, userId: twoHomes.parentUserId, role: 'co_parent' });
    await outbound(
      { familyId: other.familyId, parentUserId: twoHomes.parentUserId },
      minutesAgo(10),
      { category: 'reminder' },
    );

    const summary = await sweepMessageRetention(db.database, NOW, {
      removeObject: async () => {},
    });

    expect(summary).toEqual({ ...ZEROS, pendingAsksDeleted: 2 });
    const kept = await db.database
      .select({ id: schema.channelPendingAsks.channelMessageId })
      .from(schema.channelPendingAsks);
    expect(kept.map((row) => row.id).sort()).toEqual(
      [stillOpen, openAfterFailure, openAfterText, openForOne, openInOne].sort(),
    );
    // A second run finds nothing left to do.
    expect(await sweepMessageRetention(db.database, NOW, { removeObject: async () => {} })).toEqual(
      ZEROS,
    );
  });

  /**
   * The question is what the retention promise covers, and it lives on its own row. A
   * reply that is already a year old takes the question with it even when that row was
   * written later. A reply that is not yet a year old keeps its question.
   */
  it('deletes a question whose reply is a year old, even when the question row is newer', async () => {
    const openBeside = async (repliedAt: Date) => {
      const { familyId, parentUserId } = await seedFamily();
      const [row] = await db.database
        .insert(schema.channelMessages)
        .values({
          familyId,
          parentUserId,
          channel: 'sms',
          direction: 'out',
          category: 'reply',
          status: 'delivered',
          body: null,
          createdAt: repliedAt,
        })
        .returning({ id: schema.channelMessages.id });
      await db.database.insert(schema.channelPendingAsks).values({
        channelMessageId: row?.id as string,
        familyId,
        question: 'hows the weather tomorrow',
        missing: 'which city',
        createdAt: ago(1),
      });
      return row?.id as string;
    };
    await openBeside(ago(366));
    const keptId = await openBeside(ago(364));

    const summary = await sweepMessageRetention(db.database, NOW, {
      removeObject: async () => {},
    });

    expect(summary).toEqual({ ...ZEROS, pendingAsksDeleted: 1 });
    expect(
      await db.database
        .select({ id: schema.channelPendingAsks.channelMessageId })
        .from(schema.channelPendingAsks),
    ).toEqual([{ id: keptId }]);
  });

  /**
   * A later word is not always the turn's answer. It is still a later word to that
   * parent, and the reader no longer treats the question as the last thing Hale sent
   * once the turn that sent it is over. Ten minutes is past the turn deadline, so the
   * hourly sweep deletes the row.
   */
  it('deletes a question once a later word is Hale’s last word to that parent', async () => {
    const MINUTE_MS = 60 * 1000;
    const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * MINUTE_MS);
    const asked = async () => {
      const to = await seedFamily();
      const [row] = await db.database
        .insert(schema.channelMessages)
        .values({
          ...to,
          channel: 'sms',
          direction: 'out',
          category: 'reply',
          status: 'sent',
          createdAt: minutesAgo(30),
        })
        .returning({ id: schema.channelMessages.id });
      await db.database.insert(schema.channelPendingAsks).values({
        channelMessageId: row?.id as string,
        familyId: to.familyId,
        question: 'hows the weather tomorrow',
        missing: 'which city',
      });
      return { ...to, channelMessageId: row?.id as string };
    };

    const closed = await asked();
    await db.database.insert(schema.channelMessages).values({
      familyId: closed.familyId,
      parentUserId: closed.parentUserId,
      channel: 'sms',
      direction: 'out',
      category: 'reply',
      status: 'sent',
      templateKey: 'coach_reply',
      createdAt: minutesAgo(10),
    });
    const stillOpen = await asked();

    const summary = await sweepMessageRetention(db.database, NOW, {
      removeObject: async () => {},
    });

    expect(summary).toEqual({ ...ZEROS, pendingAsksDeleted: 1 });
    expect(
      await db.database
        .select({ id: schema.channelPendingAsks.channelMessageId })
        .from(schema.channelPendingAsks),
    ).toEqual([{ id: stillOpen.channelMessageId }]);
  });

  /**
   * The sweep can land while a turn is still working. A word inside the turn deadline
   * can belong to a turn that has not finished reading the question.
   */
  it('keeps a question whose later word is still inside the turn deadline', async () => {
    const secondsAgo = (seconds: number) => new Date(NOW.getTime() - seconds * 1000);
    const to = await seedFamily();
    const [row] = await db.database
      .insert(schema.channelMessages)
      .values({
        ...to,
        channel: 'sms',
        direction: 'out',
        category: 'reply',
        status: 'sent',
        createdAt: secondsAgo(30),
      })
      .returning({ id: schema.channelMessages.id });
    await db.database.insert(schema.channelPendingAsks).values({
      channelMessageId: row?.id as string,
      familyId: to.familyId,
      question: 'hows the weather tomorrow',
      missing: 'which city',
    });
    await db.database.insert(schema.channelMessages).values({
      ...to,
      channel: 'sms',
      direction: 'out',
      category: 'reply',
      status: 'sent',
      templateKey: 'coach_reply',
      createdAt: secondsAgo(10),
    });

    const summary = await sweepMessageRetention(db.database, NOW, {
      removeObject: async () => {},
    });

    expect(summary).toEqual({ ...ZEROS, pendingAsksDeleted: 0 });
    expect(
      await db.database
        .select({ id: schema.channelPendingAsks.channelMessageId })
        .from(schema.channelPendingAsks),
    ).toEqual([{ id: row?.id }]);
  });

  it('deletes a question once the later word is older than the turn deadline', async () => {
    const to = await seedFamily();
    const [row] = await db.database
      .insert(schema.channelMessages)
      .values({
        ...to,
        channel: 'sms',
        direction: 'out',
        category: 'reply',
        status: 'sent',
        createdAt: new Date(NOW.getTime() - PENDING_ASK_READ_LEASE_MS - 60_000),
      })
      .returning({ id: schema.channelMessages.id });
    await db.database.insert(schema.channelPendingAsks).values({
      channelMessageId: row?.id as string,
      familyId: to.familyId,
      question: 'hows the weather tomorrow',
      missing: 'which city',
    });
    await db.database.insert(schema.channelMessages).values({
      ...to,
      channel: 'sms',
      direction: 'out',
      category: 'reply',
      status: 'sent',
      templateKey: 'coach_reply',
      createdAt: new Date(NOW.getTime() - PENDING_ASK_READ_LEASE_MS - 1),
    });

    const summary = await sweepMessageRetention(db.database, NOW, {
      removeObject: async () => {},
    });

    expect(summary).toEqual({ ...ZEROS, pendingAsksDeleted: 1 });
    expect(
      await db.database
        .select({ id: schema.channelPendingAsks.channelMessageId })
        .from(schema.channelPendingAsks),
    ).toEqual([]);
  });

  /** A year-old reply is the retention promise. A word sent a second ago does not keep
   * the question. */
  it('deletes a year-old question even when another word went out a second ago', async () => {
    const to = await seedFamily();
    const [row] = await db.database
      .insert(schema.channelMessages)
      .values({
        ...to,
        channel: 'sms',
        direction: 'out',
        category: 'reply',
        status: 'sent',
        createdAt: ago(366),
      })
      .returning({ id: schema.channelMessages.id });
    await db.database.insert(schema.channelPendingAsks).values({
      channelMessageId: row?.id as string,
      familyId: to.familyId,
      question: 'hows the weather tomorrow',
      missing: 'which city',
      createdAt: ago(1),
    });
    await db.database.insert(schema.channelMessages).values({
      ...to,
      channel: 'sms',
      direction: 'out',
      category: 'reply',
      status: 'sent',
      templateKey: 'coach_reply',
      createdAt: new Date(NOW.getTime() - 1000),
    });

    const summary = await sweepMessageRetention(db.database, NOW, {
      removeObject: async () => {},
    });

    expect(summary).toEqual({ ...ZEROS, pendingAsksDeleted: 1 });
    expect(
      await db.database
        .select({ id: schema.channelPendingAsks.channelMessageId })
        .from(schema.channelPendingAsks),
    ).toEqual([]);
  });

  /** Erasure is the family cascade (runDeletionSweep deletes the family row). The
   * question's row hangs off the family and off the reply, and both go. */
  it('does not leave a pending question behind when the family is erased', async () => {
    const { familyId, parentUserId } = await seedFamily();
    const [reply] = await db.database
      .insert(schema.channelMessages)
      .values({
        familyId,
        parentUserId,
        channel: 'sms',
        direction: 'out',
        category: 'reply',
        status: 'delivered',
      })
      .returning({ id: schema.channelMessages.id });
    await db.database.insert(schema.channelPendingAsks).values({
      channelMessageId: reply?.id as string,
      familyId,
      question: 'hows the weather tomorrow',
      missing: 'which city',
    });
    await db.database
      .update(schema.families)
      .set({ scheduledDeletionAt: ago(1) })
      .where(eq(schema.families.id, familyId));
    const pending = () =>
      db.database
        .select({ question: schema.channelPendingAsks.question })
        .from(schema.channelPendingAsks);
    // Positive control: it is there to be erased.
    expect(await pending()).toEqual([{ question: 'hows the weather tomorrow' }]);

    const swept = await runDeletionSweep(db.database, NOW, async () => {});

    expect(swept.erased).toBe(1);
    expect(await pending()).toEqual([]);
  });

  it('covers a group-chat message from someone who is not a Hale user', async () => {
    const oldSecret = 'grandma in the group: swim at four, not a hale user';
    const oldPhone = '+14165550199';
    await db.database.insert(schema.smsIntakeSessions).values({
      phoneHash: 'blind-old-stranger',
      phoneEncrypted: oldPhone,
      state: 'awaiting_details',
      dataEncrypted: oldSecret,
      updatedAt: ago(400),
      createdAt: ago(400),
    });
    const youngSecret = 'a stranger who texted last week';
    const youngPhone = '+14165550100';
    await db.database.insert(schema.smsIntakeSessions).values({
      phoneHash: 'blind-young-stranger',
      phoneEncrypted: youngPhone,
      state: 'awaiting_details',
      dataEncrypted: youngSecret,
      updatedAt: ago(364),
      createdAt: ago(364),
    });

    const summary = await sweepMessageRetention(db.database, NOW);

    expect(summary.intakeSessionsRedacted).toBe(1);
    const sessions = await db.database
      .select({
        phoneHash: schema.smsIntakeSessions.phoneHash,
        phoneEncrypted: schema.smsIntakeSessions.phoneEncrypted,
        dataEncrypted: schema.smsIntakeSessions.dataEncrypted,
        closedAt: schema.smsIntakeSessions.closedAt,
        userId: schema.smsIntakeSessions.userId,
      })
      .from(schema.smsIntakeSessions);
    const oldSession = sessions.find((row) => row.phoneHash === 'blind-old-stranger');
    const youngSession = sessions.find((row) => row.phoneHash === 'blind-young-stranger');
    expect(oldSession).toMatchObject({
      phoneHash: 'blind-old-stranger',
      phoneEncrypted: INTAKE_CONTENT_REDACTED,
      dataEncrypted: INTAKE_CONTENT_REDACTED,
      userId: null,
    });
    expect(oldSession?.closedAt).not.toBeNull();
    expect(oldSession?.dataEncrypted).not.toContain('grandma');
    expect(oldSession?.phoneEncrypted).not.toContain('416');
    expect(youngSession).toMatchObject({
      phoneEncrypted: youngPhone,
      dataEncrypted: youngSecret,
      closedAt: null,
      userId: null,
    });

    const again = await sweepMessageRetention(db.database, NOW);
    expect(again.intakeSessionsRedacted).toBe(0);
  });

  it('stops at the batch cap and leaves the rest for the next run', async () => {
    const { familyId, parentUserId } = await seedFamily();
    for (let i = 0; i < 5; i += 1) {
      await channelMessage({
        familyId,
        parentUserId,
        body: `old body ${i}`,
        createdAt: new Date(ago(400).getTime() + i * 1000),
      });
    }

    const first = await sweepMessageRetention(db.database, NOW, { batchSize: 2 });
    expect(first).toEqual({ ...ZEROS, channelMessagesRedacted: 2 });

    const remaining = await db.database
      .select({ body: schema.channelMessages.body })
      .from(schema.channelMessages);
    const stillThere = remaining.filter((row) => row.body !== null);
    expect(stillThere).toHaveLength(3);

    const second = await sweepMessageRetention(db.database, NOW, { batchSize: 2 });
    expect(second.channelMessagesRedacted).toBe(2);
    const afterSecond = await db.database
      .select({ body: schema.channelMessages.body })
      .from(schema.channelMessages);
    expect(afterSecond.filter((row) => row.body !== null)).toHaveLength(1);
  });
});

/**
 * The pending-ask table arrives with migration 0167, which need not be applied before
 * this code runs. The hourly sweep on a database without it still does every other table.
 */
describe('sweepMessageRetention on a database without migration 0167', () => {
  let before0167: TestDb;

  beforeAll(async () => {
    before0167 = await createTestDb('0163_drop_retired_auth_tables.sql');
    await before0167.exec(
      'ALTER TABLE channel_messages ADD COLUMN IF NOT EXISTS inbound_media jsonb',
    );
    // The group bit (0185, VIL-463) rides on every ledger row too.
    await before0167.exec('ALTER TABLE channel_messages ADD COLUMN IF NOT EXISTS in_group boolean');
    // And the inbound service (0233), which drizzle names on every ledger row.
    await before0167.exec(
      'ALTER TABLE channel_messages ADD COLUMN IF NOT EXISTS provider_service text',
    );
    // And the door's unread opt-out read (0238), which drizzle names on every ledger row.
    await before0167.exec(
      'ALTER TABLE channel_messages ADD COLUMN IF NOT EXISTS opt_out_unread boolean',
    );
    // And the recorded send time (0249, VIL-302), which drizzle names on every ledger row.
    await before0167.exec(
      'ALTER TABLE channel_messages ADD COLUMN IF NOT EXISTS send_recorded_at timestamptz',
    );
    // And the signup consume stamp (0299), which drizzle names on every ledger row.
    await before0167.exec(
      'ALTER TABLE channel_messages ADD COLUMN IF NOT EXISTS signup_consumed_at timestamptz',
    );
  });

  afterAll(async () => {
    await before0167.close();
  });

  it('names the missing table and still clears an old message body', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // Raw SQL: drizzle's insert names every column of today's families row,
    // including street_address, which this database does not have.
    const {
      rows: [family],
    } = await before0167.client.query<{ id: string }>(
      'insert into families (display_name, province_or_state) values ($1, $2) returning id',
      ['Household', 'ON'],
    );
    // Raw SQL: drizzle's insert names every column of today's schema, and this database
    // stops before the columns later migrations added to users.
    const {
      rows: [parent],
    } = await before0167.client.query<{ id: string }>(
      'insert into users (external_auth_id) values ($1) returning id',
      ['google_retention_before_0167'],
    );
    await before0167.database.insert(schema.channelMessages).values({
      familyId: family?.id as string,
      parentUserId: parent?.id as string,
      channel: 'sms',
      direction: 'in',
      category: 'reply',
      status: 'delivered',
      body: 'an old text',
      createdAt: ago(366),
    });

    const summary = await sweepMessageRetention(before0167.database, NOW, {
      removeObject: async () => {},
    });

    expect(summary).toEqual({ ...ZEROS, channelMessagesRedacted: 1 });
    expect(warn.mock.calls).toEqual([
      [{ outcome: 'not_migrated' }, 'message retention: pending-ask table missing'],
    ]);
    warn.mockRestore();
  });
});
