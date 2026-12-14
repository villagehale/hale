import { type CalendarStanding, schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeTransport } from '~/lib/channel/intake/transport';
import type { SentinelClassification } from '~/lib/sentinel';
import { scriptedNoticeWriter } from '~/lib/testing/email-alert-notice';
import {
  type TestDb,
  createTestDb,
  seedChild,
  seedFamily,
  seedIntegration,
} from '~/lib/testing/pglite';
import {
  type CalendarAlertPorts,
  type CalendarChange,
  alertParentForCalendarChanges,
} from './calendar-alert';
import {
  type EmailAlertPorts,
  type EmailAlertResult,
  type GmailAlertEnvelope,
  alertParentForGmailSweep,
  emailAlertDedupeKey,
} from './email-alert';

/**
 * The 2026-12-07 burst: nine alert-worthy items became nine texts in one minute.
 * A sweep folds them into one Kat-style message. A calendar change and an email
 * about that same event are one text. Webhook and cron sharing one history range
 * are covered in sync.test.ts.
 */

let db: TestDb;
let family: { familyId: string; parentUserId: string };
let integrationId: string;

const NOW = new Date('2026-09-17T15:00:00.000Z');
const PHONE = '+14375550123';
const TITLES = ['swim', 'skate', 'piano', 'soccer', 'art', 'chess', 'dance', 'coding', 'library'];

const SWIM: CalendarChange = {
  eventId: 'ev-swim',
  updated: '2026-09-10T12:00:00.000Z',
  status: 'confirmed',
  title: 'Swim lesson',
  start: { dateTime: '2026-09-19T14:00:00.000Z' },
  end: { dateTime: '2026-09-19T14:45:00.000Z' },
  standing: 'organizer',
};

const CANCELLED_SWIM: CalendarChange = {
  eventId: SWIM.eventId,
  updated: '2026-09-17T14:50:00.000Z',
  status: 'cancelled',
  start: SWIM.start,
  end: SWIM.end,
  standing: 'own',
};

beforeAll(async () => {
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
});

beforeEach(async () => {
  family = await seedFamily(db.database);
  integrationId = await seedIntegration(db.database, family.familyId, family.parentUserId);
  vi.stubEnv('F14_ENABLED', 'true');
  vi.stubEnv('EMAIL_ALERT_ENABLED', 'true');
  vi.stubEnv('CALENDAR_ALERT_ENABLED', 'true');
  vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function sentence(title: string): string {
  return `I saw the ${title} note.`;
}

function classification(
  title: string,
  eventId: string | null,
  kind: 'cancellation' | 'reschedule' = 'cancellation',
): SentinelClassification {
  return {
    status: 'classified',
    familyId: family.familyId,
    messageId: title,
    extraction: {
      kind,
      event: {
        title,
        childRef: null,
        originalTime: '2026-09-19T14:00:00.000Z',
        newTime: kind === 'reschedule' ? '2026-09-20T14:00:00.000Z' : null,
        location: null,
      },
      sourceConfidence: 0.9,
      quoteEvidence: 'the class is off',
      teenContent: false,
      teenAttributed: false,
      matchedEventRef: eventId === null ? null : { table: 'family_events', id: eventId },
    },
    usage: { triage: { promptTokens: 1, completionTokens: 1 }, extract: null },
  };
}

function emailPorts(
  transport: FakeTransport,
  classify: EmailAlertPorts['classify'],
  reread: EmailAlertPorts['rereadEnvelope'] = async () => null,
): EmailAlertPorts {
  const writer = scriptedNoticeWriter({
    children: [],
    answer: (facts) => ({ send: true, text: sentence(facts.email.title) }),
  });
  return {
    familyChildren: writer.familyChildren,
    parentLanguage: writer.parentLanguage,
    writeNotice: writer.writeNotice,
    classify,
    screenFamily: async () => 'kid',
    gate: async () => ({ allowed: true, optOut: 'full' }),
    resolvePhone: async () => PHONE,
    transport,
    threadMessage: async () => 'conv-1',
    timeZone: async () => 'America/Toronto',
    rereadEnvelope: reread,
  };
}

function calendarPorts(transport: FakeTransport): CalendarAlertPorts {
  return {
    gate: async () => ({ allowed: true, optOut: 'full' }),
    resolvePhone: async () => PHONE,
    transport,
    threadMessage: async () => 'conv-1',
    timeZone: async () => 'America/Toronto',
  };
}

function envelopes(): GmailAlertEnvelope[] {
  return TITLES.map((title, index) => ({
    messageId: `m-${title}`,
    threadId: `t-${title}`,
    labelIds: ['INBOX'],
    subject: title,
    from: 'Studio <hello@studio.example>',
    snippet: `${title} is off`,
    receivedAt: `2026-09-17T${String(index + 8).padStart(2, '0')}:00:00.000Z`,
  }));
}

async function emailSweep(
  transport: FakeTransport,
  eventId: string | null,
  items: GmailAlertEnvelope[] = envelopes(),
  options?: {
    now?: Date;
    kind?: 'cancellation' | 'reschedule';
    reread?: EmailAlertPorts['rereadEnvelope'];
  },
): Promise<readonly EmailAlertResult[]> {
  const kind = options?.kind ?? 'cancellation';
  return alertParentForGmailSweep(
    db.database,
    {
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      integrationId,
      seeding: false,
      envelopes: items,
      now: options?.now ?? NOW,
    },
    emailPorts(
      transport,
      async (envelope) => classification(envelope.subject, eventId, kind),
      options?.reread,
    ),
  );
}

async function rememberSwim(childId: string): Promise<string> {
  await alertParentForCalendarChanges(
    db.database,
    {
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      integrationId,
      seeding: true,
      changes: [SWIM],
      now: NOW,
    },
    calendarPorts(new FakeTransport()),
  );
  const [verdict] = await db.database
    .insert(schema.kidRelevanceVerdicts)
    .values({
      familyId: family.familyId,
      source: 'google_calendar',
      integrationId,
      itemKey: SWIM.eventId,
      inputHash: `hash-${SWIM.eventId}`,
      verdict: 'kid',
      teen: false,
      childId,
      decidedBy: 'model',
    })
    .returning({ id: schema.kidRelevanceVerdicts.id });
  const [event] = await db.database
    .insert(schema.familyEvents)
    .values({
      familyId: family.familyId,
      title: SWIM.title ?? '',
      startsAt: new Date(SWIM.start.dateTime ?? ''),
      endsAt: new Date(SWIM.end.dateTime ?? ''),
      source: 'parent',
      googleEventId: SWIM.eventId,
      integrationId,
      kidVerdictId: verdict?.id ?? null,
      calendarStanding: 'own' satisfies CalendarStanding,
    })
    .returning({ id: schema.familyEvents.id });
  if (!event) throw new Error('family event missing');
  return event.id;
}

async function cancelSwim(transport: FakeTransport): Promise<readonly string[]> {
  const sweep = await alertParentForCalendarChanges(
    db.database,
    {
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      integrationId,
      seeding: false,
      changes: [CANCELLED_SWIM],
      now: NOW,
    },
    calendarPorts(transport),
  );
  return sweep.changes;
}

function katBubbles(body: string): string[] {
  return body
    .split(/\n\s*\n/u)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

describe('one alert group per sweep', () => {
  it('folds nine alert-worthy emails into one Kat-style message', async () => {
    const transport = new FakeTransport();
    const outcomes = await emailSweep(transport, null);

    expect(outcomes.map((result) => result.alert)).toEqual(TITLES.map(() => 'sent'));
    expect(transport.sent).toHaveLength(1);
    const body = transport.sent[0]?.body ?? '';
    const bubbles = katBubbles(body);
    expect(bubbles.length).toBeGreaterThan(0);
    for (const bubble of bubbles) {
      expect(bubble.split('\n').length).toBeLessThanOrEqual(2);
      expect(bubble.startsWith('I ')).toBe(true);
      expect(/[.!?]$/u.test(bubble)).toBe(true);
    }
    for (const title of TITLES) expect(body).toContain(sentence(title));
    const rows = await db.database
      .select({ dedupeKey: schema.channelMessages.dedupeKey })
      .from(schema.channelMessages)
      .where(eq(schema.channelMessages.familyId, family.familyId));
    const keys = new Set(rows.map((row) => row.dedupeKey));
    for (const title of TITLES) {
      expect(keys.has(emailAlertDedupeKey(integrationId, `m-${title}`))).toBe(true);
    }
  });

  it('texts once when a cancellation email and the calendar change are the same event', async () => {
    const childId = await seedChild(db.database, family.familyId, 'Leo', 60, undefined, NOW);
    const eventId = await rememberSwim(childId);
    const transport = new FakeTransport();

    const emailed = await emailSweep(transport, eventId, [
      {
        messageId: 'm-swim',
        threadId: 't-swim',
        labelIds: ['INBOX'],
        subject: 'swim',
        from: 'Pool <hello@pool.example>',
        snippet: 'swim is off',
        receivedAt: '2026-09-17T14:00:00.000Z',
      },
    ]);
    const calendar = await cancelSwim(transport);

    expect(emailed.map((result) => result.alert)).toEqual(['sent']);
    expect(calendar).toEqual(['already_sent']);
    expect(transport.sent).toHaveLength(1);
  });

  it('texts once when the calendar cancellation arrives before the email', async () => {
    const childId = await seedChild(db.database, family.familyId, 'Leo', 60, undefined, NOW);
    const eventId = await rememberSwim(childId);
    const transport = new FakeTransport();

    const calendar = await cancelSwim(transport);
    const emailed = await emailSweep(transport, eventId, [
      {
        messageId: 'm-swim',
        threadId: 't-swim',
        labelIds: ['INBOX'],
        subject: 'swim',
        from: 'Pool <hello@pool.example>',
        snippet: 'swim is off',
        receivedAt: '2026-09-17T14:00:00.000Z',
      },
    ]);

    expect(calendar).toEqual(['sent']);
    expect(emailed.map((result) => result.alert)).toEqual(['already_sent']);
    expect(transport.sent).toHaveLength(1);
  });

  it('tells an email reschedule and a later calendar cancellation of the same event', async () => {
    const childId = await seedChild(db.database, family.familyId, 'Leo', 60, undefined, NOW);
    const eventId = await rememberSwim(childId);
    const transport = new FakeTransport();

    const emailed = await emailSweep(
      transport,
      eventId,
      [
        {
          messageId: 'm-moved',
          threadId: 't-moved',
          labelIds: ['INBOX'],
          subject: 'swim',
          from: 'Pool <hello@pool.example>',
          snippet: 'swim moved',
          receivedAt: '2026-09-17T14:00:00.000Z',
        },
      ],
      { kind: 'reschedule' },
    );
    const calendar = await cancelSwim(transport);

    expect(emailed.map((result) => result.alert)).toEqual(['sent']);
    expect(calendar).toEqual(['sent']);
    expect(transport.sent).toHaveLength(2);
  });

  it('tells a calendar cancellation and a later email reschedule of the same event', async () => {
    const childId = await seedChild(db.database, family.familyId, 'Leo', 60, undefined, NOW);
    const eventId = await rememberSwim(childId);
    const transport = new FakeTransport();

    const calendar = await cancelSwim(transport);
    const emailed = await emailSweep(
      transport,
      eventId,
      [
        {
          messageId: 'm-moved',
          threadId: 't-moved',
          labelIds: ['INBOX'],
          subject: 'swim',
          from: 'Pool <hello@pool.example>',
          snippet: 'swim moved',
          receivedAt: '2026-09-17T14:00:00.000Z',
        },
      ],
      { kind: 'reschedule' },
    );

    expect(calendar).toEqual(['sent']);
    expect(emailed.map((result) => result.alert)).toEqual(['sent']);
    expect(transport.sent).toHaveLength(2);
  });

  it('sends a held burst after the window', async () => {
    const transport = new FakeTransport();
    const first = await emailSweep(transport, null);
    expect(first.map((result) => result.alert)).toEqual(TITLES.map(() => 'sent'));
    expect(transport.sent).toHaveLength(1);

    const secondItems = TITLES.map((title, index) => ({
      messageId: `m2-${title}`,
      threadId: `t2-${title}`,
      labelIds: ['INBOX'],
      subject: `${title} later`,
      from: 'Studio <hello@studio.example>',
      snippet: `${title} is off`,
      receivedAt: `2026-09-17T${String(index + 8).padStart(2, '0')}:30:00.000Z`,
    }));
    const held = await emailSweep(transport, null, secondItems);
    expect(held.map((result) => result.alert)).toEqual(secondItems.map(() => 'hold_waiting'));
    expect(transport.sent).toHaveLength(1);

    const byId = new Map(secondItems.map((item) => [item.messageId, item]));
    const after = await emailSweep(transport, null, [], {
      now: new Date(NOW.getTime() + 61_000),
      reread: async (messageId) => byId.get(messageId) ?? null,
    });
    expect(after.map((result) => result.alert)).toEqual(secondItems.map(() => 'sent'));
    expect(transport.sent).toHaveLength(2);
    const body = transport.sent[1]?.body ?? '';
    for (const title of TITLES) expect(body).toContain(sentence(`${title} later`));
  });
});
