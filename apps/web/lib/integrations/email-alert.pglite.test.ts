import { randomUUID } from 'node:crypto';
import type { AgentClient } from '@hale/agent';
import { schema } from '@hale/db';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  coachEmailReader,
  productionCoachEmailReaderDeps,
} from '~/lib/channel/coach/read-email-tool';
import { departCoParent } from '~/lib/channel/coparent/depart';
import { FakeTransport } from '~/lib/channel/intake/transport';
import { recordWatchConsent } from '~/lib/channel/intake/watch-consent';
import { LinqSendError } from '~/lib/channel/linq/transport';
import { OPT_OUT_LINE } from '~/lib/channel/opt-out';
import {
  PROACTIVE_CATEGORY,
  assertProactiveSendAllowed,
  buildOutboundGatePorts,
} from '~/lib/channel/outbound-gate';
import { threadProactiveMessage } from '~/lib/channel/thread';
import {
  appendMessage,
  createConversation,
  loadTranscript,
  loadTranscriptWithAttachments,
  resolveNoteConversation,
} from '~/lib/coach/conversation';
import { channelSmsNoteKey } from '~/lib/coach/note-key';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { connectorItemScope } from '~/lib/integrations/kid-relevance/judge';
import {
  KID_VERDICT_TOOL,
  type KidSkillInput,
} from '~/lib/integrations/kid-relevance/skill-contract';
import * as passportCopy from '~/lib/passport/copy';
import type {
  ExtractedEvent,
  ExtractionKind,
  FamilyChildRef,
  SentinelClassification,
} from '~/lib/sentinel';
import { SIGNUP_VERIFIED_CONFIRMATION_ENABLED_ENV } from '~/lib/signup/flag';
import { recordSignupOffer } from '~/lib/signup/store';
import {
  SIGNUP_BOOKING_INTEGRATION_ID,
  recordVerifiedRegistration,
} from '~/lib/signup/verified-confirmation';
import { type ScriptedNoticeWriter, scriptedNoticeWriter } from '~/lib/testing/email-alert-notice';
import {
  type TestDb,
  createTestDb,
  seedChild,
  seedFamily,
  seedIntegration,
} from '~/lib/testing/pglite';
import { structuredReply } from '~/lib/testing/structured-reply';
import {
  EMAIL_ALERT_HOLD_MAX_HOURS,
  EMAIL_ALERT_TEMPLATE_KEY,
  type EmailAlertOutcome,
  type EmailAlertPorts,
  type EmailAlertResult,
  type GmailAlertEnvelope,
  alertParentForEmail,
  alertParentForGmailSweep,
  emailAlertDedupeKey,
  emailAlertOfferDraft,
} from './email-alert';
import type { AppointmentFacts, AppointmentRead } from './email-alert-appointment';
import { EMAIL_ALERT_BODY_ENABLED_ENV } from './email-alert-body-flag';
import type { EmailAlertNotice } from './email-alert-notice';
import { EMAIL_ALERT_OFFER_TTL_MS } from './email-alert-offer';
import { EMAIL_ALERT_ONCE_ENABLED_ENV } from './email-alert-once-flag';
import { GOING_COUNT_ENABLED_ENV, recordGoingCountShare, sessionKey } from './going';
import { type GoogleDisconnectPorts, disconnectGoogle } from './google-disconnect';
import { CONNECTOR_SCOPES } from './google-oauth';
import { saveConnection } from './store';

/**
 * The join between the sentinel and the outbound chokepoint, against the REAL DDL.
 *
 * pglite rather than a Drizzle chain fake, because the two things most likely to be wrong
 * here are both SQL: the partial unique index on `channel_messages.dedupe_key` (which is
 * what makes "at most one text per email" true under a re-fired cron) and the WHERE clause
 * in `dedupeActive` (a fake returns whatever rows it holds, so it reads "already sent"
 * for a message it has never seen). A green test over a fake would prove neither.
 *
 * The classifier is an injected PORT with a literal result, not a mocked Claude: its
 * quality is the eval suite's and its own pipeline.test.ts's job (rule #8), and what is
 * under test here is what Hale DOES with a verdict.
 */

let db: TestDb;
let family: { familyId: string; parentUserId: string };

beforeAll(async () => {
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
});

/** A fresh connection id per test: the dedupe key is (connection, message), and the
 * pglite instance is shared across the file, so a fixed one would make every test after
 * the first read as `already_sent`. */
let INTEGRATION: string;
const NOW = new Date('2026-09-17T15:00:00.000Z');
/** One alert group per minute. A second message at the same instant is held; past the window it sends. */
const PHONE = '+14165551234';
const CHILD_ID = '00000000-0000-4000-8000-0000000000c1';

const ENVELOPE = {
  subject: 'Swim class cancelled Saturday',
  from: 'Riverside Pool <info@riverside.example>',
  snippet: "Leo's Saturday swim class is cancelled this week",
  receivedAt: '2026-09-17T14:00:00.000Z',
};

function classified(
  over: Partial<ExtractedEvent> & {
    kind?: ExtractionKind;
    teenContent?: boolean;
    teenAttributed?: boolean;
  } = {},
): SentinelClassification {
  const { kind = 'cancellation', teenContent = false, teenAttributed = false, ...event } = over;
  return {
    status: 'classified',
    familyId: family.familyId,
    messageId: 'm1',
    extraction: {
      kind,
      event: {
        title: 'Saturday swim class cancelled',
        childRef: null,
        originalTime: '2026-09-19T13:00:00.000Z',
        newTime: null,
        location: null,
        ...event,
      },
      sourceConfidence: 0.9,
      quoteEvidence: 'the pool is closed this Saturday',
      teenContent,
      teenAttributed,
      matchedEventRef: null,
    },
    usage: { triage: { promptTokens: 1, completionTokens: 1 }, extract: null },
  };
}

const TRIAGED_OUT: SentinelClassification = {
  status: 'triaged_out',
  familyId: '',
  messageId: 'm1',
  extraction: null,
  usage: { triage: { promptTokens: 1, completionTokens: 1 }, extract: null },
};

interface Harness {
  ports: EmailAlertPorts;
  transport: FakeTransport;
  threaded: Array<{
    familyId: string;
    parentUserId: string;
    body: string;
    source?: schema.MessageSource | null;
  }>;
  classifyCalls: number;
  readAlertBodyCalls: number;
  /** The writer port: what it was told, and what it answered. */
  writer: ScriptedNoticeWriter;
  /** Every held message id the sweep asked Gmail for again. */
  rereads: string[];
  /** What the appointment read was handed, in order. Empty when the flag is off. */
  judgments: AppointmentFacts[];
}

function harness(
  over: {
    classification?: SentinelClassification;
    classifyThrows?: boolean;
    verdict?: Awaited<ReturnType<EmailAlertPorts['gate']>>;
    phone?: string | null;
    sendThrows?: LinqSendError;
    notice?: EmailAlertNotice;
    children?: readonly FamilyChildRef[];
    alertBody?: string;
    readAlertBodyThrows?: boolean;
    /** What a re-read of a held message finds; by default the message is still there. */
    reread?: GmailAlertEnvelope | null | 'throws';
    /** The production chokepoint and zone reader over this database, in place of a verdict. */
    productionGate?: boolean;
    /** The appointment read. Unset answers "not the same, no clash". */
    judgment?: (facts: AppointmentFacts) => Promise<AppointmentRead> | AppointmentRead;
    judgmentThrows?: boolean;
    /** The kid-item classifier, in place of a model. Unset is a stub that says kid. */
    scope?: 'kid' | 'adult' | 'unsure' | 'held';
  } = {},
): Harness {
  const transport = new FakeTransport();
  const threaded: Harness['threaded'] = [];
  const writer = scriptedNoticeWriter({
    children: over.children ?? [{ id: CHILD_ID, name: 'Robin', ageInMonths: 40 }],
    ...(over.notice === undefined ? {} : { answer: over.notice }),
  });
  const h: Harness = {
    transport,
    threaded,
    classifyCalls: 0,
    readAlertBodyCalls: 0,
    writer,
    rereads: [],
    judgments: [],
    ports: {
      familyChildren: writer.familyChildren,
      writeNotice: writer.writeNotice,
      judgeAppointment: async (facts) => {
        h.judgments.push(facts);
        if (over.judgmentThrows) throw new Error('appointment read down');
        if (over.judgment !== undefined) return over.judgment(facts);
        return { status: 'judged', judgment: { sameAs: null, clashes: [] } };
      },
      parentLanguage: writer.parentLanguage,
      readAlertBody: async () => {
        h.readAlertBodyCalls += 1;
        if (over.readAlertBodyThrows) throw new Error('gmail messages.get 503');
        return over.alertBody ?? '';
      },
      classify: async () => {
        h.classifyCalls += 1;
        if (over.classifyThrows) throw new Error('gmail messages.get 503');
        return over.classification ?? classified();
      },
      screenFamily: async () => over.scope ?? 'kid',
      gate: over.productionGate
        ? (request) => assertProactiveSendAllowed(request, buildOutboundGatePorts(db.database))
        : async () => over.verdict ?? { allowed: true, optOut: 'full' },
      resolvePhone: async () => (over.phone === undefined ? PHONE : over.phone),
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
      timeZone: over.productionGate
        ? buildOutboundGatePorts(db.database).parentTimeZone
        : async () => 'America/Toronto',
      rereadEnvelope: async (messageId) => {
        h.rereads.push(messageId);
        if (over.reread === 'throws') throw new Error('gmail messages.get 503');
        if (over.reread !== undefined) return over.reread;
        return {
          messageId,
          threadId: `t-${messageId}`,
          labelIds: ['INBOX'],
          ...ENVELOPE,
        };
      },
    },
  };
  return h;
}

function alertPair(
  h: Harness,
  messageId = 'm1',
  over: Partial<Parameters<typeof alertParentForEmail>[1]> = {},
): Promise<EmailAlertResult> {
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
      now: NOW,
      ...over,
    },
    h.ports,
  );
}

/** The ALERT axis alone, which is what nearly every test in this file is about. The
 * BOOKING axis is a second, independent answer with its own describe and its own reads —
 * kept apart here so a change to one never silently rewrites the other's assertions. */
async function alert(h: Harness, messageId = 'm1'): Promise<EmailAlertOutcome> {
  return (await alertPair(h, messageId)).alert;
}

function ledgerRows() {
  return db.database
    .select()
    .from(schema.channelMessages)
    .where(eq(schema.channelMessages.familyId, family.familyId));
}

function auditRows() {
  return db.database
    .select()
    .from(schema.auditLog)
    .where(eq(schema.auditLog.familyId, family.familyId));
}

beforeEach(async () => {
  family = await seedFamily(db.database);
  INTEGRATION = randomUUID();
  vi.stubEnv('F14_ENABLED', 'true');
  vi.stubEnv('EMAIL_ALERT_ENABLED', 'true');
  vi.stubEnv('UNTRUSTED_FIELD_MARKING_ENABLED', '');
  vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the family-scope gate', () => {
  it('does not text, book, or call the sentinel for an adult email', async () => {
    const h = harness({ scope: 'adult' });
    await expect(alert(h)).resolves.toBe('not_about_the_kids');
    expect(h.classifyCalls).toBe(0);
    expect(h.writer.seen).toEqual([]);
    expect(h.transport.sent).toEqual([]);
  });

  it('stays quiet on a due-prompt the classifier will not track', async () => {
    const h = harness({ scope: 'unsure' });
    await expect(alert(h)).resolves.toBe('not_about_the_kids');
    expect(h.classifyCalls).toBe(0);
  });

  it('retries next sweep when the scope judge does not answer', async () => {
    const h = harness({ scope: 'held' });
    await expect(alert(h)).resolves.toBe('classifier_failed');
    expect(h.classifyCalls).toBe(0);
    expect(h.transport.sent).toEqual([]);
  });

  it('lets a kid email through to the sentinel', async () => {
    const h = harness({ scope: 'kid' });
    await expect(alert(h)).resolves.toBe('sent');
    expect(h.classifyCalls).toBe(1);
  });
});

describe('alertParentForEmail', () => {
  it('sends exactly one text, ledgers it under the dedupe key, threads it and audits it', async () => {
    const h = harness();

    await expect(alert(h)).resolves.toBe('sent');

    expect(h.transport.sent).toHaveLength(1);
    const [rows, audit] = await Promise.all([ledgerRows(), auditRows()]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      category: 'email_alert',
      direction: 'out',
      channel: 'sms',
      templateKey: EMAIL_ALERT_TEMPLATE_KEY,
      dedupeKey: emailAlertDedupeKey(INTEGRATION, 'm1'),
      status: 'queued',
      providerMessageId: 'fake-out-1',
    });
    // Rule #1: the ledger never carries the sentence, let alone the email.
    expect(rows[0]?.body).toBeNull();
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      actionTaken: 'email_alert_sent',
      audience: family.parentUserId,
      targetTable: 'channel_messages',
      targetId: rows[0]?.id,
      after: { kind: 'cancellation', teenContent: false },
    });
    // The composed sentence is the wire body. Neither carries an opt-out line.
    expect(h.threaded).toHaveLength(1);
    expect(h.threaded[0]?.body).not.toContain(OPT_OUT_LINE);
    expect(h.transport.sent[0]?.body).not.toContain(OPT_OUT_LINE);
    expect(h.transport.sent[0]?.body).not.toContain('STOP to opt out.');
    expect(h.transport.sent[0]?.body).toBe(h.threaded[0]?.body);
  });

  it('sends exactly the text the writer wrote — no code-built sentence around it', async () => {
    const h = harness({ notice: { send: true, text: 'Saturday swim is off this week.' } });
    await expect(alert(h)).resolves.toBe('sent');

    expect(h.writer.seen).toHaveLength(1);
    expect(h.transport.sent[0]?.body).toBe('Saturday swim is off this week.');
    expect(h.threaded[0]?.body).toBe('Saturday swim is off this week.');
    expect(h.threaded[0]?.source).toEqual({
      kind: 'gmail',
      eventId: null,
      gmailMessageId: 'm1',
      private: false,
    });
  });

  it('hands the writer the EXTRACTION, never the snippet', async () => {
    // Rule #1: the body text of the email never reaches the facts, so it cannot be quoted
    // back from them. Flag off, it never reaches the writer either. The positive control:
    // the extraction's own title IS there.
    const h = harness({ alertBody: 'the full letter BODY_MARKER_7f3a9c2e' });
    await expect(alert(h)).resolves.toBe('sent');

    const facts = h.writer.seen[0];
    expect(facts?.email.title).toBe('Saturday swim class cancelled');
    expect(facts?.email.sender).toBe('Riverside Pool');
    expect(JSON.stringify(facts)).not.toContain(ENVELOPE.snippet);
    expect(JSON.stringify(facts)).not.toContain('info@riverside.example');
    expect(h.readAlertBodyCalls).toBe(0);
    expect(h.writer.bodies[0] ?? null).toBeNull();
  });

  it('EMAIL_ALERT_BODY_ENABLED hands the writer a fetched body for that compose, then stores none of it', async () => {
    vi.stubEnv(EMAIL_ALERT_BODY_ENABLED_ENV, 'true');
    const marker = 'BODY_MARKER_7f3a9c2e';
    const body = `Leo's Saturday swim is cancelled. ${marker} Call 416-555-0199.`;
    const h = harness({ alertBody: body });
    await expect(alert(h)).resolves.toBe('sent');

    expect(h.readAlertBodyCalls).toBe(1);
    expect(h.writer.bodies[0]).toBe(body);
    expect(JSON.stringify(h.writer.seen[0])).not.toContain(marker);
    expect(h.transport.sent[0]?.body).not.toContain(marker);
    expect(h.threaded[0]?.body).not.toContain(marker);
    const [ledger, audit, offers, occasions] = await Promise.all([
      ledgerRows(),
      auditRows(),
      db.database
        .select()
        .from(schema.emailAlertOffers)
        .where(eq(schema.emailAlertOffers.familyId, family.familyId)),
      db.database.select().from(schema.emailAlertOccasions),
    ]);
    const stored = JSON.stringify({ ledger, audit, offers, occasions });
    expect(stored).not.toContain(marker);
    expect(stored).not.toContain(body);
  });

  it('does not fetch the body for a 13+ child’s mail, even with the flag on', async () => {
    vi.stubEnv(EMAIL_ALERT_BODY_ENABLED_ENV, 'true');
    const h = harness({
      classification: classified({ teenContent: true }),
      alertBody: 'SECRET_TEEN_BODY_9c2e',
    });
    await alert(h);
    expect(h.readAlertBodyCalls).toBe(0);
    expect(h.writer.bodies[0] ?? null).toBeNull();
  });

  it('does not fetch the body when the email is attributed to a teen', async () => {
    vi.stubEnv(EMAIL_ALERT_BODY_ENABLED_ENV, 'true');
    const h = harness({
      classification: classified({ teenAttributed: true }),
      alertBody: 'SECRET_TEEN_BODY_9c2e',
    });
    await alert(h);
    expect(h.readAlertBodyCalls).toBe(0);
    expect(h.writer.bodies[0] ?? null).toBeNull();
  });

  it('a body fetch that fails still writes from facts — no fallback copy, no stored body', async () => {
    vi.stubEnv(EMAIL_ALERT_BODY_ENABLED_ENV, 'true');
    const h = harness({ readAlertBodyThrows: true });
    await expect(alert(h)).resolves.toBe('sent');
    expect(h.readAlertBodyCalls).toBe(1);
    expect(h.writer.bodies[0] ?? null).toBeNull();
    expect(h.transport.sent).toHaveLength(1);
  });

  it('texts a family that is not on the allowlist when F14_ENABLED is exactly true', async () => {
    vi.stubEnv('F14_ENABLED', 'true');
    vi.stubEnv('F14_FAMILY_ALLOWLIST', '00000000-0000-4000-8000-000000000000');
    const h = harness();

    await expect(alert(h)).resolves.toBe('sent');
    expect(h.transport.sent).toHaveLength(1);
  });

  it('is dark behind F14 — no classifier call, no text, nothing written', async () => {
    vi.stubEnv('F14_ENABLED', 'false');
    const h = harness();

    await expect(alert(h)).resolves.toBe('dark');

    expect(h.classifyCalls).toBe(0);
    expect(h.transport.sent).toEqual([]);
    await expect(ledgerRows()).resolves.toEqual([]);
  });

  it('a second sweep over the same message sends nothing and costs no classifier call', async () => {
    const first = harness();
    await expect(alert(first)).resolves.toBe('sent');

    const second = harness();
    await expect(alert(second)).resolves.toBe('already_sent');
    expect(second.classifyCalls).toBe(0);
    expect(second.transport.sent).toEqual([]);
    await expect(ledgerRows()).resolves.toHaveLength(1);
  });

  it('a DIFFERENT message in the same mailbox is still alerted', async () => {
    // Kills the mutation that drops the WHERE clause from the dedupe read (a fake DB
    // cannot fail this one — it returns whatever rows it holds).
    await expect(alert(harness())).resolves.toBe('sent');
    await expect(alert(harness(), 'm2')).resolves.toBe('sent');
    await expect(ledgerRows()).resolves.toHaveLength(2);
  });

  it('a newsletter is triaged out: no gate call, no ledger claim, and the key stays free', async () => {
    const h = harness({ classification: TRIAGED_OUT });

    await expect(alert(h)).resolves.toBe('not_parenting');

    expect(h.transport.sent).toEqual([]);
    await expect(ledgerRows()).resolves.toEqual([]);
    // Nothing was spent: if the same message is later re-read and IS parenting, it can
    // still be sent.
    await expect(alert(harness())).resolves.toBe('sent');
  });

  it('a gate hold leaves a RECEIPT on the ledger and does not consume the dedupe key', async () => {
    // The row is the record that Hale read a parenting email at 23:40 and chose to stay
    // quiet — a console line is not a receipt (the welcome card's shape,
    // lib/channel/intake/welcome-card.ts). The debt the sweep re-offers is its own row.
    const held = harness({ verdict: { allowed: false, reason: 'quiet_hours' } });
    await expect(alert(held)).resolves.toBe('gate_refused:quiet_hours');
    expect(held.transport.sent).toEqual([]);

    const rows = await ledgerRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      category: 'email_alert',
      direction: 'out',
      // No inbound phone turn yet: the parent's door is SMS.
      channel: 'sms',
      templateKey: EMAIL_ALERT_TEMPLATE_KEY,
      status: 'suppressed_quiet_hours',
      // NEVER the key: the unique index is total over non-null keys, so a suppression
      // carrying it would block the very send it is a record of not making.
      dedupeKey: null,
      providerMessageId: null,
      body: null,
    });
    await expect(auditRows()).resolves.toMatchObject([
      { actionTaken: 'email_alert_held', audience: family.parentUserId },
    ]);

    const later = harness();
    await expect(alert(later)).resolves.toBe('sent');
    expect(later.transport.sent).toHaveLength(1);
  });

  it('a hold for a parent who texts on iMessage is recorded on iMessage, not SMS', async () => {
    await db.database.insert(schema.channelMessages).values({
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      channel: 'imessage',
      direction: 'in',
      category: 'reply',
      templateKey: 'inbound',
      providerChatId: 'chat-door',
      status: 'delivered',
    });

    const held = harness({ verdict: { allowed: false, reason: 'quiet_hours' } });
    await expect(alert(held)).resolves.toBe('gate_refused:quiet_hours');

    const rows = await ledgerRows();
    const hold = rows.find((r) => r.direction === 'out');
    expect(hold).toMatchObject({ channel: 'imessage', status: 'suppressed_quiet_hours' });
  });

  it('names each gate hold separately and records it under its own suppression status', async () => {
    for (const reason of ['not_enrolled', 'no_watch_consent'] as const) {
      await expect(alert(harness({ verdict: { allowed: false, reason } }))).resolves.toBe(
        `gate_refused:${reason}`,
      );
    }
    const rows = await ledgerRows();
    expect(rows.map((r) => r.status).sort()).toEqual(['suppressed_consent', 'suppressed_consent']);
    expect(rows.map((r) => r.dedupeKey)).toEqual([null, null]);
  });

  it('a classifier that throws is a named outcome, never a throw into the sweep', async () => {
    // A throw from here is caught by syncConnection and marks the Gmail CONNECTION
    // errored — Hale blaming Google for its own outage.
    const h = harness({ classifyThrows: true });
    await expect(alert(h)).resolves.toBe('classifier_failed');
    await expect(ledgerRows()).resolves.toEqual([]);
  });

  it('a provider refusal fails the claimed row in place and keeps the key spent', async () => {
    const h = harness({ sendThrows: new LinqSendError('21610', 400, true) });
    await expect(alert(h)).resolves.toBe('send_failed');

    const rows = await ledgerRows();
    expect(rows[0]).toMatchObject({ status: 'failed', errorCode: '21610' });
    // At-most-once: a failed delivery must never un-consume idempotency.
    await expect(alert(harness())).resolves.toBe('already_sent');
    await expect(auditRows()).resolves.toEqual([]);
  });

  it('an allowed verdict with no sendable number is recorded, not thrown', async () => {
    const h = harness({ phone: null });
    await expect(alert(h)).resolves.toBe('no_send_target');
    const rows = await ledgerRows();
    expect(rows[0]).toMatchObject({ status: 'failed', errorCode: 'no_send_target' });
  });
});

describe('alertParentForGmailSweep', () => {
  function envelope(n: number, receivedAt?: string): GmailAlertEnvelope {
    return {
      messageId: `m${n}`,
      threadId: `t-m${n}`,
      labelIds: ['INBOX'],
      subject: ENVELOPE.subject,
      from: ENVELOPE.from,
      snippet: ENVELOPE.snippet,
      ...(receivedAt === undefined ? {} : { receivedAt }),
    };
  }

  function sweep(
    h: Harness,
    over: Partial<Parameters<typeof alertParentForGmailSweep>[1]> = {},
  ): Promise<readonly EmailAlertOutcome[]> {
    return sweepPairs(h, over).then((results) => results.map((r) => r.alert));
  }

  function sweepPairs(
    h: Harness,
    over: Partial<Parameters<typeof alertParentForGmailSweep>[1]> = {},
  ): Promise<readonly EmailAlertResult[]> {
    return alertParentForGmailSweep(
      db.database,
      {
        familyId: family.familyId,
        parentUserId: family.parentUserId,
        integrationId: INTEGRATION,
        seeding: false,
        envelopes: [],
        now: NOW,
        ...over,
      },
      h.ports,
    );
  }

  it('alerts NOTHING on the seeding run — 25 old emails are not 25 texts', async () => {
    const h = harness();
    const envelopes = [1, 2, 3].map((n) => envelope(n, `2026-09-1${n}T10:00:00.000Z`));

    await expect(sweep(h, { seeding: true, envelopes })).resolves.toEqual([
      'seeding_run',
      'seeding_run',
      'seeding_run',
    ]);
    expect(h.classifyCalls).toBe(0);
    expect(h.transport.sent).toEqual([]);
  });

  it('a mailbox with no connecting user has nobody to text, and says so', async () => {
    const h = harness();
    await expect(
      sweep(h, { parentUserId: null, envelopes: [envelope(1, '2026-09-17T10:00:00.000Z')] }),
    ).resolves.toEqual(['no_parent_user']);
    expect(h.classifyCalls).toBe(0);
  });

  it('reads every dated envelope, oldest first, and drops none for a count', async () => {
    const h = harness();
    // 12 messages, m1 oldest .. m12 newest. All of them are told.
    const envelopes = Array.from({ length: 12 }, (_, i) =>
      envelope(i + 1, `2026-09-17T${String(i + 1).padStart(2, '0')}:00:00.000Z`),
    );

    const outcomes = await sweep(h, { envelopes });

    expect(outcomes.filter((o) => o === 'sent')).toHaveLength(12);
    expect(h.classifyCalls).toBe(12);
    const rows = await ledgerRows();
    const alerted = new Set(rows.map((r) => r.dedupeKey));
    expect(alerted.has(emailAlertDedupeKey(INTEGRATION, 'm12'))).toBe(true);
    expect(alerted.has(emailAlertDedupeKey(INTEGRATION, 'm1'))).toBe(true);
    expect(alerted.has(emailAlertDedupeKey(INTEGRATION, 'm2'))).toBe(true);
  });

  it('skips a message Gmail gave no internalDate for, and still reads the rest', async () => {
    const h = harness();
    const outcomes = await sweep(h, {
      envelopes: [envelope(1), envelope(2, '2026-09-17T10:00:00.000Z')],
    });
    expect(outcomes).toEqual(['no_received_at', 'sent']);
    expect(h.classifyCalls).toBe(1);
  });

  it('produces exactly one outcome per envelope, so the cron summary adds up', async () => {
    const h = harness();
    const envelopes = Array.from({ length: 12 }, (_, i) =>
      envelope(i + 1, `2026-09-17T${String(i + 1).padStart(2, '0')}:00:00.000Z`),
    );
    envelopes.push(envelope(13));
    await expect(sweep(h, { envelopes })).resolves.toHaveLength(13);
  });
});

describe('the email_alert lane', () => {
  const offerable = () =>
    classified({
      kind: 'new_event',
      title: 'Picture day',
      originalTime: null,
      newTime: '2026-10-02T13:00:00.000Z',
    });

  function offerRows() {
    return db.database
      .select()
      .from(schema.emailAlertOffers)
      .where(eq(schema.emailAlertOffers.familyId, family.familyId));
  }

  function sweepInput(
    over: Partial<Parameters<typeof alertParentForGmailSweep>[1]> = {},
  ): Parameters<typeof alertParentForGmailSweep>[1] {
    return {
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      integrationId: INTEGRATION,
      seeding: false,
      envelopes: [
        { messageId: 'm1', threadId: 't-m1', labelIds: ['INBOX'], ...ENVELOPE },
        {
          messageId: 'm2',
          threadId: 't-m2',
          labelIds: ['INBOX'],
          subject: ENVELOPE.subject,
          from: ENVELOPE.from,
          snippet: '',
        },
      ],
      now: NOW,
      ...over,
    };
  }

  it('alertParentForEmail: lane off sends nothing, writes no row and names lane_off', async () => {
    vi.stubEnv('EMAIL_ALERT_ENABLED', undefined);
    const h = harness({ classification: offerable() });

    await expect(alertPair(h)).resolves.toEqual({ alert: 'lane_off', booking: null, going: null });

    expect(h.classifyCalls).toBe(0);
    expect(h.transport.sent).toEqual([]);
    expect(h.threaded).toEqual([]);
    await expect(ledgerRows()).resolves.toEqual([]);
    await expect(offerRows()).resolves.toEqual([]);
    await expect(auditRows()).resolves.toEqual([]);
  });

  it('alertParentForEmail: lane exactly true sends the text and writes its offer', async () => {
    vi.stubEnv('EMAIL_ALERT_ENABLED', 'true');
    const h = harness({ classification: offerable() });

    await expect(alert(h)).resolves.toBe('sent');

    expect(h.transport.sent).toHaveLength(1);
    await expect(offerRows()).resolves.toHaveLength(1);
  });

  it('alertParentForGmailSweep: lane off names EVERY envelope lane_off before reading the clock', async () => {
    vi.stubEnv('EMAIL_ALERT_ENABLED', 'false');
    const h = harness({ classification: offerable() });
    const timeZone = vi.spyOn(h.ports, 'timeZone');
    vi.spyOn(console, 'info').mockImplementation(() => {});

    const outcomes = await alertParentForGmailSweep(db.database, sweepInput(), h.ports);

    expect(outcomes).toEqual([
      { alert: 'lane_off', booking: null, going: null },
      { alert: 'lane_off', booking: null, going: null },
    ]);
    expect(timeZone).not.toHaveBeenCalled();
    expect(h.classifyCalls).toBe(0);
    expect(h.transport.sent).toEqual([]);
    await expect(ledgerRows()).resolves.toEqual([]);
    await expect(offerRows()).resolves.toEqual([]);
  });

  it('a lane-off sweep still writes verdicts and sends nothing', async () => {
    vi.stubEnv('EMAIL_ALERT_ENABLED', undefined);
    const integrationId = await seedIntegration(
      db.database,
      family.familyId,
      family.parentUserId,
      'gmail',
    );
    const calls: KidSkillInput[] = [];
    const respond = async (request: Record<string, unknown>) => {
      const messages = request.messages as { content: string }[];
      const input = JSON.parse(messages[0]?.content ?? '{}') as KidSkillInput;
      calls.push(input);
      return structuredReply(
        request,
        KID_VERDICT_TOOL,
        {
          verdicts: input.items.map((item) => ({
            ref: item.ref,
            reason: 'about the children',
            verdict: 'kid',
            childName: null,
          })),
        },
        { input_tokens: 1, output_tokens: 1 },
      );
    };
    const client = {
      messages: {
        create: respond,
        stream: (request: Record<string, unknown>) => ({ finalMessage: () => respond(request) }),
      },
    } as unknown as AgentClient;
    const h = harness();
    h.ports.screenFamily = (envelope) =>
      connectorItemScope(
        db.database,
        {
          familyId: family.familyId,
          integrationId,
          source: 'gmail',
          itemKey: envelope.messageId,
          title: `screened body for ${envelope.messageId}`,
          sender: envelope.from,
          now: NOW,
          deadline: new Date('2099-01-01T00:00:00.000Z'),
        },
        client,
      );
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});

    const outcomes = await alertParentForGmailSweep(
      db.database,
      sweepInput({ integrationId }),
      h.ports,
    );

    expect(outcomes).toEqual([
      { alert: 'lane_off', booking: null, going: null },
      { alert: 'lane_off', booking: null, going: null },
    ]);
    expect(h.transport.sent).toEqual([]);
    expect(h.classifyCalls).toBe(0);
    expect(calls).toHaveLength(2);
    const verdicts = await db.database
      .select({
        itemKey: schema.kidRelevanceVerdicts.itemKey,
        verdict: schema.kidRelevanceVerdicts.verdict,
      })
      .from(schema.kidRelevanceVerdicts)
      .where(eq(schema.kidRelevanceVerdicts.familyId, family.familyId));
    expect(verdicts.map((row) => row.itemKey).sort()).toEqual(['m1', 'm2']);
    expect(verdicts.every((row) => row.verdict === 'kid')).toBe(true);
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({
        familyId: family.familyId,
        integrationId,
        envelopes: 2,
        judged: 2,
        held: 0,
        sent: 0,
      }),
      'gmail sweep: lane_off',
    );
    await expect(ledgerRows()).resolves.toEqual([]);
  });

  it('alertParentForGmailSweep: the backfill pass is held by its caller (backfillBookedMail), not per envelope here', async () => {
    vi.stubEnv('EMAIL_ALERT_ENABLED', undefined);
    vi.stubEnv('BOOKED_DETECTION_ENABLED', 'false');
    const h = harness({ classification: offerable() });
    vi.spyOn(console, 'info').mockImplementation(() => {});

    const outcomes = await alertParentForGmailSweep(
      db.database,
      sweepInput({
        backfill: true,
        envelopes: [{ messageId: 'm1', threadId: 't-m1', labelIds: ['INBOX'], ...ENVELOPE }],
      }),
      h.ports,
    );

    expect(outcomes).toEqual([
      { alert: 'backfill_suppressed', booking: 'booked_dark', going: null },
    ]);
    expect(h.transport.sent).toEqual([]);
  });

  it('alertParentForGmailSweep: lane exactly true reaches the send', async () => {
    vi.stubEnv('EMAIL_ALERT_ENABLED', 'true');
    const h = harness({ classification: offerable() });
    vi.spyOn(console, 'info').mockImplementation(() => {});

    const outcomes = await alertParentForGmailSweep(db.database, sweepInput(), h.ports);

    expect(outcomes.map((o) => o.alert)).toEqual(['no_received_at', 'sent']);
    expect(h.transport.sent).toHaveLength(1);
  });
});

describe('the offer at the end', () => {
  /**
   * The question Hale may end on, and the row that has to exist before it may ask it.
   *
   * #649 removed "I can add it to your week - reply YES" because nothing consumed the YES:
   * a parent doing what the text said reached the coach with nothing drafted, or, with one
   * unrelated action pending, approved THAT one. The writer is told whether there is an
   * offer, and its refusals hold its question to that (email-alert-notice.test.ts). So the
   * two halves are asserted together here: the `offer` fact the writer was handed, and the
   * row. One without the other is the bug coming back.
   */
  const future = (
    over: Partial<ExtractedEvent> & {
      kind?: ExtractionKind;
      teenContent?: boolean;
      teenAttributed?: boolean;
    } = {},
  ) =>
    classified({
      kind: 'new_event',
      title: 'Picture day',
      originalTime: null,
      newTime: '2026-10-02T13:00:00.000Z',
      ...over,
    });

  function offerRows() {
    return db.database
      .select()
      .from(schema.emailAlertOffers)
      .where(eq(schema.emailAlertOffers.familyId, family.familyId));
  }

  it('writes ONE offer row against the text the writer was told could ask', async () => {
    const h = harness({ classification: future({ location: 'the gym' }) });

    await expect(alert(h)).resolves.toBe('sent');

    expect(h.writer.seen[0]?.offer).toBe('add_to_week');
    expect(h.transport.sent[0]?.body).toContain('?');
    const [rows, offers] = await Promise.all([ledgerRows(), offerRows()]);
    const sent = rows.find((row) => row.dedupeKey !== null);
    expect(offers).toHaveLength(1);
    expect(offers[0]).toMatchObject({
      parentUserId: family.parentUserId,
      integrationId: INTEGRATION,
      messageId: 'm1',
      kind: 'new_event',
      title: 'Picture day',
      location: 'the gym',
      // Against the row that carried it: an offer nobody was told about is not an offer.
      channelMessageId: sent?.id,
      resolvedAt: null,
      resolution: null,
      eventId: null,
    });
    const offer = offers[0];
    if (!offer) throw new Error('no offer row');
    expect(offer.startsAt.toISOString()).toBe('2026-10-02T13:00:00.000Z');
    // 24h from the send, applied at the reader rather than by a sweep.
    expect(offer.expiresAt.getTime() - NOW.getTime()).toBe(EMAIL_ALERT_OFFER_TTL_MS);
  });

  it('holds the offer fact and the row to the same decision, shape by shape', async () => {
    // Each of these is a way the question would be untrue. No row means the writer was
    // told there is no offer, in one table so a future shape cannot get one without the other.
    const silent: Array<[string, SentinelClassification]> = [
      // A cancellation is the REMOVAL of a date; putting it on the week is the opposite.
      ['a cancellation', classified()],
      // Nothing to put anywhere.
      ['no usable time', future({ newTime: null })],
      ['a time the model did not write as a date', future({ newTime: 'next Friday' })],
      // An offer to put last Tuesday on your week is a sentence nobody would write.
      ['a date already past', future({ newTime: '2026-09-01T13:00:00.000Z' })],
      // The pipeline genericized the title, so there is no occasion left to add — and
      // adding one would re-disclose what the teen gate just removed (rule #1).
      ['a 13+ child', future({ teenContent: true })],
      // A confident logistics read of a 13+ child's email keeps its title for the text,
      // but an offer row would hold a teen's occasion past it.
      ['a 13+ child read as logistics', future({ teenAttributed: true })],
      // A title that survives sanitising as nothing at all.
      ['a title outside the alphabet', future({ title: '。。。' })],
      // A reminder, including a know-before-you-go note, is how to attend. Asking to add
      // it ends the text on a question instead of the constraint.
      [
        'a reminder',
        classified({
          kind: 'reminder_only',
          title: "Sheraton Hawai'i Bowl",
          originalTime: '2026-10-02T13:00:00.000Z',
          newTime: null,
        }),
      ],
    ];

    for (const [why, classification] of silent) {
      family = await seedFamily(db.database);
      INTEGRATION = randomUUID();
      const h = harness({ classification });

      await expect(alert(h), why).resolves.toBe('sent');

      expect(h.writer.seen[0]?.offer, why).toBeNull();
      expect(h.transport.sent[0]?.body, why).not.toContain('?');
      await expect(offerRows(), why).resolves.toHaveLength(0);
    }
  });

  it('tells the writer a Google Calendar event is the parent’s own, and offers nothing', async () => {
    // The event is already on the parent's calendar; asking to add it is asking twice.
    const from = 'Google Calendar <calendar-notification@google.com>';
    const event = {
      title: 'Gymnastics',
      childRef: null,
      originalTime: '2026-10-01T20:15:00.000Z',
      newTime: null,
      location: 'the gym',
    };
    expect(
      emailAlertOfferDraft({
        kind: 'reminder_only',
        event,
        teenContent: false,
        teenAttributed: false,
        matchedEventRef: null,
        booked: false,
        from,
        now: NOW,
      }),
    ).toBeNull();

    const h = harness({ classification: classified({ kind: 'reminder_only', ...event }) });
    await expect(
      alertPair(h, 'm-cal', {
        envelope: {
          subject: 'Notification: Gymnastics',
          from,
          snippet: 'Gymnastics tomorrow',
          receivedAt: '2026-09-17T14:00:00.000Z',
        },
      }),
    ).resolves.toMatchObject({ alert: 'sent' });
    expect(h.writer.seen[0]).toMatchObject({ fromParentsOwnCalendar: true, offer: null });
    await expect(offerRows()).resolves.toHaveLength(0);
  });

  it('drafts no offer for a 13+ child’s email, and one for the same email otherwise', () => {
    const draft = (teenAttributed: boolean) =>
      emailAlertOfferDraft({
        kind: 'new_event',
        event: {
          title: 'Picture day',
          childRef: null,
          originalTime: null,
          newTime: '2026-10-02T13:00:00.000Z',
          location: null,
        },
        teenContent: false,
        teenAttributed,
        matchedEventRef: null,
        booked: false,
        from: ENVELOPE.from,
        now: NOW,
      });
    expect(draft(true)).toBeNull();
    expect(draft(false)).toMatchObject({ kind: 'new_event', title: 'Picture day' });
  });
});

/**
 * THE TWO TEXTS THAT REACHED A PARENT, recreated with fake names. Both came from code that
 * built "<sender> sent something about <title>" for an extraction that could not say what
 * the email was. There is no such sentence any more: an `unclear` reading is nothing sent,
 * decided before the writer is paid for, and the writer's own "not about the kids" or
 * "unclear" is nothing sent too.
 */
describe('nothing is sent unless the writer says it is about the kids', () => {
  const HOLADE = {
    subject: 'Your weekly update',
    from: 'Holade <hello@holade.example>',
    snippet: 'This week at Holade',
    receivedAt: '2026-09-17T14:00:00.000Z',
  };
  const SELF_MAIL = {
    subject: 'Regular hour program',
    from: 'Avery Lin <avery.lin@mail.example>',
    snippet: 'Notes on the regular hour program',
    receivedAt: '2026-09-17T14:00:00.000Z',
  };

  async function nothingWritten(h: Harness) {
    expect(h.transport.sent).toEqual([]);
    expect(h.threaded).toEqual([]);
    await expect(ledgerRows()).resolves.toEqual([]);
    await expect(auditRows()).resolves.toEqual([]);
  }

  it('sends an alert for a kid soccer space-offered extraction', async () => {
    const h = harness({
      classification: classified({
        kind: 'new_event',
        title: 'Saturday soccer',
        originalTime: null,
        newTime: '2026-12-26T16:00:00.000Z',
        childRef: CHILD_ID,
      }),
    });
    await expect(
      alertPair(h, 'm1', {
        envelope: {
          subject: 'A space opened in Saturday soccer',
          from: 'Harbour Soccer <hello@harboursoccer.example>',
          snippet: 'A space is now available in Saturday soccer for Sebastian',
          receivedAt: '2026-09-17T14:00:00.000Z',
        },
      }),
    ).resolves.toMatchObject({ alert: 'sent' });
    expect(h.transport.sent).toHaveLength(1);
  });

  it('does not disguise a truncated extraction as unclear', async () => {
    const h = harness({ classifyThrows: true });
    await expect(alert(h)).resolves.toBe('classifier_failed');
    expect(h.transport.sent).toEqual([]);
  });

  it('PROD CASE 1: "<vendor> sent something about Unknown" — an unclear reading asks the writer', async () => {
    const h = harness({
      classification: classified({ kind: 'unclear', title: 'Unknown' }),
      notice: { send: false, why: 'unclear' },
    });
    await expect(alertPair(h, 'm1', { envelope: HOLADE })).resolves.toEqual({
      alert: 'unclear',
      booking: null,
      going: null,
      unclearStep: 'notice_writer',
      stoppedStep: 'notice_writer',
    });
    expect(h.writer.seen).toHaveLength(1);
    expect(h.writer.seen[0]?.email.kind).toBe('unclear');
    await nothingWritten(h);
  });

  it('PROD CASE 2: the parent’s own mail about "Regular hour program" asks the writer', async () => {
    const h = harness({
      classification: classified({ kind: 'unclear', title: 'Regular hour program' }),
      notice: { send: false, why: 'unclear' },
    });
    await expect(alertPair(h, 'm1', { envelope: SELF_MAIL })).resolves.toMatchObject({
      alert: 'unclear',
      unclearStep: 'notice_writer',
    });
    expect(h.writer.seen).toHaveLength(1);
    await nothingWritten(h);
    // The same email read as a kind the writer does decide: its "no" is nothing sent.
    family = await seedFamily(db.database);
    const writerSaysNo = harness({
      classification: classified({ kind: 'new_event', title: 'Regular hour program' }),
      notice: { send: false, why: 'not_about_the_kids' },
    });
    await expect(alertPair(writerSaysNo, 'm1', { envelope: SELF_MAIL })).resolves.toEqual({
      alert: 'not_about_the_kids',
      booking: null,
      going: null,
      stoppedStep: 'notice_writer',
    });
    expect(writerSaysNo.writer.seen[0]?.email).toMatchObject({
      sender: 'Avery Lin',
      subject: 'Regular hour program',
      title: 'Regular hour program',
    });
    expect(writerSaysNo.writer.seen[0]?.children).toEqual([{ name: 'Robin', ageYears: 3 }]);
    await nothingWritten(writerSaysNo);
  });

  it('a kid email the extractor called unclear still alerts when the writer can tell', async () => {
    const h = harness({
      classification: classified({ kind: 'unclear', title: 'Daycare label pack' }),
      alertBody: 'Order for Sebby: daycare label pack, ships this week.',
      notice: { send: true, text: 'A daycare label pack for Sebby is on the way.' },
    });
    await expect(
      alertPair(h, 'm-labels', {
        envelope: {
          subject: 'Your label order',
          from: 'Mabel Labels <hello@labels.example>',
          snippet: 'Thanks for your order',
          receivedAt: '2026-09-17T14:00:00.000Z',
        },
      }),
    ).resolves.toMatchObject({ alert: 'sent' });
    expect(h.writer.seen[0]?.email.kind).toBe('unclear');
    expect(h.writer.bodies[0]).toContain('daycare label pack');
    expect(h.transport.sent).toHaveLength(1);
  });

  it('names every writer refusal as its own outcome, and writes nothing — not even a hold', async () => {
    const cases: Array<[Extract<EmailAlertNotice, { send: false }>['why'], EmailAlertOutcome]> = [
      ['not_about_the_kids', 'not_about_the_kids'],
      ['unclear', 'unclear'],
      ['unwritten', 'notice_unwritten'],
    ];
    for (const [why, outcome] of cases) {
      family = await seedFamily(db.database);
      INTEGRATION = randomUUID();
      // A gate that would hold proves the writer runs first: no suppression receipt.
      const h = harness({
        notice: { send: false, why },
        verdict: { allowed: false, reason: 'quiet_hours' },
      });
      await expect(alert(h), why).resolves.toBe(outcome);
      expect(h.writer.seen, why).toHaveLength(1);
      await nothingWritten(h);
    }
  });

  it('a writer failure leaves the dedupe key unspent', async () => {
    await expect(alert(harness({ notice: { send: false, why: 'unwritten' } }))).resolves.toBe(
      'notice_unwritten',
    );
    await expect(alert(harness())).resolves.toBe('sent');
  });

  it('an unwritten notice pages ops and sends nothing', async () => {
    const posted: string[] = [];
    vi.stubEnv('VERCEL_ENV', 'production');
    vi.stubEnv('OPS_SLACK_WEBHOOK_URL', 'https://hooks.example.test/ops');
    vi.stubGlobal('fetch', async (url: string, init?: { body?: string }) => {
      if (url === 'https://hooks.example.test/ops') {
        posted.push(JSON.parse(init?.body ?? '{}').text);
      }
      return new Response('ok', { status: 200 });
    });

    await expect(alert(harness({ notice: { send: false, why: 'unwritten' } }))).resolves.toBe(
      'notice_unwritten',
    );
    expect(posted).toEqual([expect.stringContaining('email_alert_notice_unwritten')]);
    expect(await ledgerRows()).toEqual([]);
  });

  it('a 13+ child’s mail reaches the writer category-only (rule #1)', async () => {
    const h = harness({
      classification: classified({
        kind: 'new_event',
        title: 'a message about school',
        childRef: CHILD_ID,
        newTime: '2026-10-02T13:00:00.000Z',
        location: 'Room 4',
        teenContent: true,
      }),
    });
    await expect(alert(h)).resolves.toBe('sent');
    expect(h.writer.seen[0]?.children).toEqual([]);
    expect(h.writer.seen[0]).toMatchObject({
      private: true,
      offer: null,
      otherHaleFamiliesGoing: null,
      email: {
        sender: null,
        subject: null,
        namedChild: null,
        was: null,
        when: null,
        location: null,
        title: 'a message about school',
      },
    });
    expect(h.threaded[0]?.source).toEqual({
      kind: 'gmail',
      eventId: null,
      gmailMessageId: 'm1',
      private: true,
    });
    expect(h.transport.sent[0]?.body).not.toContain(ENVELOPE.snippet);
  });
});

/**
 * ALREADY ON THE CALENDAR (main 08c24b497, email-alert.ts:1252): a matched event dropped
 * only the offer and still texted, which sent a second Storytime text at 13:00 for an
 * event the family already held. Matched and unchanged is nothing sent; a cancellation or
 * a move of that event is the news, and still sends.
 */
describe('an email about an event already on the calendar', () => {
  function matched(kind: ExtractionKind, over: Partial<ExtractedEvent> = {}) {
    const c = classified({
      kind,
      title: 'Storytime',
      originalTime: '2026-09-19T17:00:00.000Z',
      newTime: null,
      ...over,
    });
    if (!c.extraction) throw new Error('fixture lost its extraction');
    c.extraction.matchedEventRef = { table: 'family_events', id: randomUUID() };
    return c;
  }

  for (const kind of ['reminder_only', 'new_event', 'booking_confirmation'] as const) {
    it(`MATCHED, UNCHANGED (${kind}): nothing sent, and the writer is never asked`, async () => {
      const h = harness({ classification: matched(kind) });
      const result = await alertPair(h);
      expect(result.alert).toBe('already_on_calendar');
      expect(result.going).toBeNull();
      expect(h.writer.seen).toEqual([]);
      expect(h.transport.sent).toEqual([]);
      expect(h.threaded).toEqual([]);
      await expect(ledgerRows()).resolves.toEqual([]);
      await expect(
        db.database
          .select()
          .from(schema.emailAlertOffers)
          .where(eq(schema.emailAlertOffers.familyId, family.familyId)),
      ).resolves.toEqual([]);
    });
  }

  it('MATCHED, CANCELLED: sends, and the writer knows it is on the calendar', async () => {
    const h = harness({ classification: matched('cancellation') });
    await expect(alert(h)).resolves.toBe('sent');
    expect(h.transport.sent).toHaveLength(1);
    expect(h.writer.seen[0]).toMatchObject({
      alreadyOnCalendar: true,
      offer: null,
      email: { kind: 'cancellation', title: 'Storytime' },
    });
  });

  it('MATCHED, RESCHEDULED: sends with both times, and offers nothing', async () => {
    const h = harness({
      classification: matched('reschedule', { newTime: '2026-09-20T17:00:00.000Z' }),
    });
    await expect(alert(h)).resolves.toBe('sent');
    expect(h.transport.sent).toHaveLength(1);
    expect(h.writer.seen[0]).toMatchObject({
      alreadyOnCalendar: true,
      offer: null,
      email: {
        kind: 'reschedule',
        was: { date: 'Saturday, September 19, 2026', time: '1:00 PM' },
        when: { date: 'Sunday, September 20, 2026', time: '1:00 PM' },
      },
    });
  });

  it('the same Storytime, unmatched, is still told — the match is what makes it a duplicate', async () => {
    const h = harness({
      classification: classified({
        kind: 'reminder_only',
        title: 'Storytime',
        originalTime: '2026-09-19T17:00:00.000Z',
      }),
    });
    await expect(alert(h)).resolves.toBe('sent');
    expect(h.writer.seen[0]?.alreadyOnCalendar).toBe(false);
  });
});

describe('the gate registration', () => {
  it('files email alerts on their own ledger category', () => {
    expect(PROACTIVE_CATEGORY.email_alert).toBe('email_alert');
  });
});

/**
 * ...and the same feature through the REAL alert path, where the question is not what the
 * words are but whether the query runs at all.
 */
describe('the going count in the alert path', () => {
  const RECEIPT = {
    subject: 'Registration Confirmation - Swim Level 2',
    from: 'Brookfield Recreation <noreply@recreation.brookfield.example.ca>',
    snippet: "You're registered for Swim Level 2.",
    receivedAt: '2026-09-17T14:00:00.000Z',
  };
  const FIRST_SESSION = '2026-09-26T13:00:00.000Z';
  /** The fragment only the going count's own SELECT carries — how "the query was never
   * issued" is observed rather than inferred from an answer that would look the same
   * either way. */
  const COUNT_QUERY = '"activity_bookings"."session_key" =';

  function receipt(): SentinelClassification {
    return classified({
      kind: 'booking_confirmation',
      title: 'Swim Level 2',
      originalTime: null,
      newTime: FIRST_SESSION,
      location: 'the Leisure Centre',
    });
  }

  /** Another household already holding this session — a ROW, because their booking is data
   * rather than behaviour under test. The key is computed by the SHIPPED function, so a
   * change to the fold moves the fixture with it. */
  async function otherFamilyBooked(name: string): Promise<string> {
    const other = await seedFamily(db.database, name);
    counted.push(other.familyId);
    const [message] = await db.database
      .insert(schema.channelMessages)
      .values({
        familyId: other.familyId,
        parentUserId: other.parentUserId,
        channel: 'sms',
        direction: 'out',
        category: 'email_alert',
        status: 'sent',
      })
      .returning({ id: schema.channelMessages.id });
    await db.database.insert(schema.activityBookings).values({
      familyId: other.familyId,
      parentUserId: other.parentUserId,
      integrationId: randomUUID(),
      messageId: randomUUID(),
      providerHost: 'recreation.brookfield.example.ca',
      title: 'Swim Level 2',
      firstSessionAt: new Date(FIRST_SESSION),
      sessionKey: sessionKey({
        providerHost: 'recreation.brookfield.example.ca',
        title: 'Swim Level 2',
        titleIsFallback: false,
        firstSessionAt: new Date(FIRST_SESSION),
      }),
      channelMessageId: message?.id as string,
    });
    await recordGoingCountShare(db.database, {
      familyId: other.familyId,
      parentUserId: other.parentUserId,
      granted: true,
    });
    return other.familyId;
  }

  /** Every statement the driver actually ran this call. The observation point the pglite
   * harness documents for exactly this: an invariant the caller's ANSWER cannot show. */
  async function statementsDuring<T>(run: () => Promise<T>): Promise<{ sql: string[]; out: T }> {
    const sql: string[] = [];
    const query = db.client.query.bind(db.client);
    const exec = db.client.exec.bind(db.client);
    db.client.query = ((text: string, ...rest: unknown[]) => {
      sql.push(String(text));
      return (query as (...a: unknown[]) => unknown)(text, ...rest);
    }) as typeof db.client.query;
    db.client.exec = ((text: string, ...rest: unknown[]) => {
      sql.push(String(text));
      return (exec as (...a: unknown[]) => unknown)(text, ...rest);
    }) as typeof db.client.exec;
    try {
      return { sql, out: await run() };
    } finally {
      db.client.query = query;
      db.client.exec = exec;
    }
  }

  /** The households seeded as already holding the session, this test only. */
  let counted: string[] = [];

  beforeEach(async () => {
    vi.stubEnv('BOOKED_DETECTION_ENABLED', 'true');
    counted = [];
    // The pglite instance is shared across this file and the count reads ACROSS families,
    // so an earlier describe's bookings would be counted into this one's sentence.
    await db.database.delete(schema.activityBookings);
    await db.database.delete(schema.goingCountOptIns);
  });

  it('speaks the count, audits the NUMBER and nothing else, and writes no row on the other side', async () => {
    vi.stubEnv(GOING_COUNT_ENABLED_ENV, 'true');
    await otherFamilyBooked('Other A');
    await otherFamilyBooked('Other B');
    const h = harness({ classification: receipt() });

    await expect(alertPair(h, 'm1', { envelope: RECEIPT })).resolves.toEqual({
      alert: 'sent',
      booking: 'recorded',
      going: 'shown',
    });
    expect(h.writer.seen[0]?.otherHaleFamiliesGoing).toBe(2);
    expect(h.writer.seen[0]?.offer).toBe('add_to_calendar');

    const sent = (await auditRows()).find((row) => row.actionTaken === 'email_alert_sent');
    // `toEqual` rather than `toMatchObject`: the rule for this row is enums and flags only,
    // and a subset match would pass with the provider's domain sitting beside the number.
    expect(sent?.after).toEqual({
      kind: 'booking_confirmation',
      teenContent: false,
      othersCount: 2,
    });
    const trail = JSON.stringify(sent?.after);
    for (const leak of ['brookfield', 'Swim Level 2', FIRST_SESSION]) {
      expect(trail).not.toContain(leak);
    }

    // THE FOURTH-AXIS ASSERTION: the counted households get NO audit row and NO message. A
    // row in their trail saying their booking was counted would tell them another Hale
    // family is in their child's class — the same disclosure, in reverse, unasked. This is
    // the one that would catch anybody "improving" the design by auditing the subjects.
    expect(counted).toHaveLength(2);
    for (const id of counted) {
      const rows = await db.database
        .select({ actionTaken: schema.auditLog.actionTaken })
        .from(schema.auditLog)
        .where(eq(schema.auditLog.familyId, id));
      // Their own yes to being counted — never a row that names this family's receipt.
      expect(rows.map((row) => row.actionTaken)).toEqual(['going_count_opt_in_recorded']);
      // Exactly the one row this fixture wrote to hang their booking off, and nothing Hale
      // sent: no second text, no suppression receipt, no thread.
      await expect(
        db.database
          .select()
          .from(schema.channelMessages)
          .where(eq(schema.channelMessages.familyId, id)),
      ).resolves.toHaveLength(1);
    }
  });

  it('says nothing, and audits null, when only one other family holds the session', async () => {
    vi.stubEnv(GOING_COUNT_ENABLED_ENV, 'true');
    await otherFamilyBooked('Other A');
    const h = harness({ classification: receipt() });

    await expect(alertPair(h, 'm1', { envelope: RECEIPT })).resolves.toMatchObject({
      going: 'below_floor',
    });
    expect(h.writer.seen[0]?.otherHaleFamiliesGoing).toBeNull();
    const sent = (await auditRows()).find((row) => row.actionTaken === 'email_alert_sent');
    expect(sent?.after).toEqual({
      kind: 'booking_confirmation',
      teenContent: false,
      othersCount: null,
    });
  });

  it('never speaks twice about one session — the second receipt is a repeat', async () => {
    vi.stubEnv(GOING_COUNT_ENABLED_ENV, 'true');
    await otherFamilyBooked('Other A');
    await otherFamilyBooked('Other B');
    const first = harness({ classification: receipt() });
    await expect(alertPair(first, 'm1', { envelope: RECEIPT })).resolves.toMatchObject({
      going: 'shown',
    });

    // A provider that sends "Registration confirmed" and then "Payment receipt" is two
    // receipts for one session. Reading 2 at 09:00 and 3 at 14:00 would tell this family
    // that exactly one household registered in between.
    const second = harness({ classification: receipt() });
    await expect(alertPair(second, 'm2', { envelope: RECEIPT })).resolves.toMatchObject({
      going: 'repeat_receipt',
    });
    expect(second.writer.seen[0]?.otherHaleFamiliesGoing).toBeNull();
  });

  it('a receipt later the same day refreshes the row and does not raise the count', async () => {
    vi.stubEnv(GOING_COUNT_ENABLED_ENV, 'true');
    await otherFamilyBooked('Other A');
    await otherFamilyBooked('Other B');
    const first = harness({ classification: receipt() });
    await expect(alertPair(first, 'm1', { envelope: RECEIPT })).resolves.toMatchObject({
      booking: 'recorded',
      going: 'shown',
    });
    expect(first.writer.seen[0]?.otherHaleFamiliesGoing).toBe(2);

    // The invoice said 1:00; the receipt says 1:30 and spells the title differently.
    // Same class, same UTC day. A second row would be a second follow-up, and a
    // second session key would let the next family read 3.
    const second = harness({
      classification: classified({
        kind: 'booking_confirmation',
        title: 'swim LEVEL 2',
        originalTime: null,
        newTime: '2026-09-26T13:30:00.000Z',
        location: 'the Leisure Centre',
      }),
    });
    await expect(
      alertPair(second, 'm2', {
        envelope: {
          ...RECEIPT,
          subject: 'Payment receipt — Swim Level 2',
          snippet: 'Receipt for Swim Level 2. You are registered.',
        },
      }),
    ).resolves.toMatchObject({ booking: 'refreshed', going: 'repeat_receipt' });
    expect(second.writer.seen[0]?.otherHaleFamiliesGoing).toBeNull();

    const rows = await db.database
      .select()
      .from(schema.activityBookings)
      .where(eq(schema.activityBookings.familyId, family.familyId));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.messageId).toBe('m1');
    expect(
      (await auditRows()).filter((row) => row.actionTaken === 'activity_booking_recorded'),
    ).toHaveLength(1);
  });

  it('DARK: the query is not issued at all, and the writer is handed no count', async () => {
    await otherFamilyBooked('Other A');
    await otherFamilyBooked('Other B');
    const lit = harness({ classification: receipt() });
    vi.stubEnv(GOING_COUNT_ENABLED_ENV, 'true');
    await alertPair(lit, 'm1', { envelope: RECEIPT });
    expect(lit.writer.seen[0]?.otherHaleFamiliesGoing).toBe(2);

    // ...and now with the flag in its `vercel env add` failure shape.
    vi.stubEnv(GOING_COUNT_ENABLED_ENV, 'true\n');
    const dark = harness({ classification: receipt() });
    const { sql, out } = await statementsDuring(() => alertPair(dark, 'm2', { envelope: RECEIPT }));
    expect(out.going).toBe('going_dark');
    expect(sql.some((text) => text.includes(COUNT_QUERY))).toBe(false);
    expect(dark.writer.seen[0]?.otherHaleFamiliesGoing).toBeNull();
    // The positive control for the observation itself: a LIT run of a class this
    // family does not already hold does issue the count query. A second receipt of
    // the class above returns before that query — it is already a repeat.
    const litAgain = harness({
      classification: classified({
        kind: 'booking_confirmation',
        title: 'Skating Level 1',
        originalTime: null,
        newTime: FIRST_SESSION,
        location: 'the Leisure Centre',
      }),
    });
    vi.stubEnv(GOING_COUNT_ENABLED_ENV, 'true');
    const observed = await statementsDuring(() => alertPair(litAgain, 'm3', { envelope: RECEIPT }));
    expect(observed.sql.some((text) => text.includes(COUNT_QUERY))).toBe(true);
  });

  it('DARK-BOOKED: a family whose bookings are not recorded reads nobody else’s', async () => {
    // Two flags, two questions, and the count is downstream of both: dark-booked there is
    // no booking frame to carry a clause, so reading other households' rows for it would
    // be a disclosure query run for a sentence that cannot exist.
    vi.stubEnv(GOING_COUNT_ENABLED_ENV, 'true');
    vi.stubEnv('BOOKED_DETECTION_ENABLED', 'false');
    await otherFamilyBooked('Other A');
    await otherFamilyBooked('Other B');
    const h = harness({ classification: receipt() });
    const { sql, out } = await statementsDuring(() => alertPair(h, 'm1', { envelope: RECEIPT }));
    expect(out).toEqual({ alert: 'sent', booking: 'booked_dark', going: null });
    expect(sql.some((text) => text.includes(COUNT_QUERY))).toBe(false);
  });

  it('withholds the count for a 13+ child, and says which gate did it', async () => {
    vi.stubEnv(GOING_COUNT_ENABLED_ENV, 'true');
    await otherFamilyBooked('Other A');
    await otherFamilyBooked('Other B');
    const h = harness({
      classification: classified({
        kind: 'booking_confirmation',
        title: 'Swim Level 2',
        originalTime: null,
        newTime: FIRST_SESSION,
        location: null,
        teenAttributed: true,
      }),
    });
    // No booking, therefore no count — and the going axis keeps the teen reason rather than
    // folding it into "never reached the decision", because that rate is rule #1's.
    await expect(alertPair(h, 'm1', { envelope: RECEIPT })).resolves.toEqual({
      alert: 'sent',
      booking: 'teen_attributed',
      going: 'teen_attributed',
    });
    expect(h.writer.seen[0]?.otherHaleFamiliesGoing).toBeNull();
  });

  it('ERASURE: deleting one counted family drops the count the writer is handed', async () => {
    vi.stubEnv(GOING_COUNT_ENABLED_ENV, 'true');
    const erasedId = await otherFamilyBooked('Other A');
    await otherFamilyBooked('Other B');
    // THE POSITIVE CONTROL FIRST, on a household of its own: without it the assertion below
    // passes on a count that was never 2. Note that this leg WRITES a third booking, which
    // is why both it and Other A are erased next - the claim is about the cascade, and a
    // count that fell because one household was never in it would prove nothing.
    const control = await sweepDetail('Third', 'm1');
    expect(control.result.going).toBe('shown');
    expect(control.othersGoing).toBe(2);

    // The cascade IS the erasure path - `runDeletionSweep` issues one DELETE FROM families
    // and lets it take the bookings - so it is asserted rather than trusted, and the count
    // is a query rather than an aggregate precisely so nothing has to recompute.
    await db.database
      .delete(schema.families)
      .where(inArray(schema.families.id, [erasedId, control.familyId]));

    const { result, othersGoing } = await sweepDetail('Fifth', 'm2');
    expect(result.going).toBe('below_floor');
    expect(othersGoing).toBeNull();
  });

  /** One fresh household receiving this same receipt - the shape both erasure legs need. */
  async function sweepDetail(
    name: string,
    messageId: string,
  ): Promise<{ familyId: string; result: EmailAlertResult; othersGoing: number | null }> {
    const household = await seedFamily(db.database, name);
    const h = harness({ classification: receipt() });
    const result = await alertParentForEmail(
      db.database,
      {
        familyId: household.familyId,
        parentUserId: household.parentUserId,
        integrationId: randomUUID(),
        messageId,
        threadId: `t-${messageId}`,
        labelIds: ['INBOX'],
        envelope: RECEIPT,
        timeZone: 'America/Toronto',
        now: NOW,
      },
      h.ports,
    );
    return {
      familyId: household.familyId,
      result,
      othersGoing: h.writer.seen[0]?.otherHaleFamiliesGoing ?? null,
    };
  }

  async function signupForThisClass(childId: string) {
    const offer = await recordSignupOffer(db.database, {
      familyId: family.familyId,
      childId,
      parentUserId: family.parentUserId,
      activityKey: 'swim-level-2',
      registrationUrl: 'https://recreation.brookfield.example.ca/register',
      sessions: [
        {
          id: 'sat',
          label: 'Swim Level 2',
          startsAt: FIRST_SESSION,
          endsAt: FIRST_SESSION,
          full: false,
          priceCents: 1000,
        },
      ],
      approvedPriceCents: null,
      now: NOW,
    });
    if (!offer.ok) throw new Error(offer.reason);
    return offer.id;
  }

  it('a confirmation email for a registration already told sends no second text', async () => {
    const childId = await seedChild(db.database, family.familyId, 'Ada', 40);
    const offerId = await signupForThisClass(childId);
    vi.stubEnv(SIGNUP_VERIFIED_CONFIRMATION_ENABLED_ENV, 'true');
    const recorded = await recordVerifiedRegistration(
      db.database,
      {
        offerId,
        familyId: family.familyId,
        parentUserId: family.parentUserId,
        childId,
        registrationUrl: 'https://recreation.brookfield.example.ca/register',
        sessions: [
          {
            id: 'sat',
            label: 'Swim Level 2',
            startsAt: FIRST_SESSION,
            endsAt: FIRST_SESSION,
            full: false,
            priceCents: 1000,
          },
        ],
        choiceIds: ['sat'],
        choiceIndex: 0,
        now: NOW,
      },
      { kind: 'not_configured' },
    );
    expect(recorded.recorded).toBe(true);
    const h = harness({ classification: receipt() });
    await expect(alertPair(h, 'm-city', { envelope: RECEIPT })).resolves.toMatchObject({
      alert: 'signup_already_told',
      booking: 'refreshed',
    });
    expect(h.writer.seen).toEqual([]);
    const rows = await db.database
      .select()
      .from(schema.activityBookings)
      .where(eq(schema.activityBookings.familyId, family.familyId));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.signupOfferId).toBe(offerId);
    expect(rows[0]?.integrationId).not.toBe(SIGNUP_BOOKING_INTEGRATION_ID);
  });

  it('with the flag off, the same email still tells the parent', async () => {
    const childId = await seedChild(db.database, family.familyId, 'Ada', 40);
    const offerId = await signupForThisClass(childId);
    await db.database.insert(schema.activityBookings).values({
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      integrationId: SIGNUP_BOOKING_INTEGRATION_ID,
      messageId: `signup:${offerId}`,
      providerHost: 'recreation.brookfield.example.ca',
      title: 'Swim Level 2',
      firstSessionAt: new Date(FIRST_SESSION),
      signupOfferId: offerId,
      dedupeKey: 'recreation.brookfield.example.ca|swim level 2|2026-09-26',
    });
    vi.stubEnv(SIGNUP_VERIFIED_CONFIRMATION_ENABLED_ENV, '');
    const h = harness({ classification: receipt() });
    const result = await alertPair(h, 'm-city-off', { envelope: RECEIPT });
    expect(result.alert).not.toBe('signup_already_told');
    expect(h.writer.seen.length).toBeGreaterThan(0);
  });

  it('a confirmation email for a different child does not attach', async () => {
    const childId = await seedChild(db.database, family.familyId, 'Ada', 40);
    const offerId = await signupForThisClass(childId);
    vi.stubEnv(SIGNUP_VERIFIED_CONFIRMATION_ENABLED_ENV, 'true');
    await recordVerifiedRegistration(
      db.database,
      {
        offerId,
        familyId: family.familyId,
        parentUserId: family.parentUserId,
        childId,
        registrationUrl: 'https://recreation.brookfield.example.ca/register',
        sessions: [
          {
            id: 'sat',
            label: 'Swim Level 2',
            startsAt: FIRST_SESSION,
            endsAt: FIRST_SESSION,
            full: false,
            priceCents: 1000,
          },
        ],
        choiceIds: ['sat'],
        choiceIndex: 0,
        now: NOW,
      },
      { kind: 'not_configured' },
    );
    const h = harness({
      classification: classified({
        kind: 'booking_confirmation',
        title: 'Swim Level 2',
        originalTime: null,
        newTime: FIRST_SESSION,
        location: 'the Leisure Centre',
        childRef: '00000000-0000-4000-8000-000000000099',
      }),
    });
    const result = await alertPair(h, 'm-other-child', { envelope: RECEIPT });
    expect(result.alert).not.toBe('signup_already_told');
    expect(h.writer.seen.length).toBeGreaterThan(0);
    const [signupRow] = await db.database
      .select({ integrationId: schema.activityBookings.integrationId })
      .from(schema.activityBookings)
      .where(eq(schema.activityBookings.signupOfferId, offerId));
    expect(signupRow?.integrationId).toBe(SIGNUP_BOOKING_INTEGRATION_ID);
  });
});

describe('the notice is the whole text, and the thread keeps the email for the coach', () => {
  const WRITTEN = 'Saturday swim is off this week.';

  async function connectGmail(): Promise<void> {
    const integrationId = await seedIntegration(
      db.database,
      family.familyId,
      family.parentUserId,
      'gmail',
    );
    await db.database
      .update(schema.integrations)
      .set({ scopes: [...CONNECTOR_SCOPES.gmail] })
      .where(eq(schema.integrations.id, integrationId));
  }

  async function storedRows() {
    const conversationId = (await resolveNoteConversation(
      family.familyId,
      channelSmsNoteKey(family.parentUserId),
      db.database,
    )) as string;
    const rows = await db.database
      .select({ content: schema.messages.content, source: schema.messages.source })
      .from(schema.messages)
      .where(eq(schema.messages.conversationId, conversationId));
    return { conversationId, rows };
  }

  async function readEmail(conversationId: string, body = 'the email body') {
    const fetched: string[] = [];
    const reader = coachEmailReader({
      ...productionCoachEmailReaderDeps(db.database),
      accessToken: async () => 'token-1',
      fetchBody: async (id) => {
        fetched.push(id);
        return body;
      },
    });
    const result = await reader.read({
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      conversationId,
      gmailMessageId: 'm1',
    });
    return { result, fetched };
  }

  // VIL-616: a later turn has every tool, so the sender's words never ride into it. The
  // transcript keeps only the pointer `read_email` needs, and Hale's own alert text.
  // VIL-619: the row keeps no sender words either, only whether the email is private.
  it('stores no sender words on the row, and a later turn replays only the pointer', async () => {
    const h = harness({ notice: { send: true, text: WRITTEN } });
    h.ports.threadMessage = threadProactiveMessage;
    await expect(alert(h)).resolves.toBe('sent');

    expect(h.transport.sent[0]?.body).toBe(WRITTEN);
    expect(h.transport.sent[0]?.body).not.toContain(ENVELOPE.snippet);

    const { conversationId, rows: stored } = await storedRows();
    expect(stored).toEqual([
      {
        content: WRITTEN,
        source: { kind: 'gmail', eventId: null, gmailMessageId: 'm1', private: false },
      },
    ]);
    const row = JSON.stringify(stored);
    expect(row).not.toContain(ENVELOPE.snippet);
    expect(row).not.toContain(ENVELOPE.subject);
    expect(row).not.toContain('info@riverside.example');

    const transcript = await loadTranscript(conversationId, db.database);
    expect(transcript.map((turn) => turn.role)).toEqual(['assistant', 'tool']);
    expect(transcript[0]?.content).toBe(WRITTEN);
    expect(JSON.parse(transcript[1]?.content as string)).toEqual({
      kind: 'gmail',
      gmailMessageId: 'm1',
      eventId: null,
    });

    const trail = JSON.stringify(await auditRows());
    expect(trail).not.toContain(ENVELOPE.snippet);
    expect(trail).not.toContain(ENVELOPE.subject);
  });

  // The age floor, not the model's teen flag: a confident logistics read of a 13+ child's
  // email has teenContent false and teenAttributed true, and is still a teen's email.
  it.each([
    { teenAttributed: false, private: false, read: true },
    { teenAttributed: true, private: true, read: false },
  ])(
    'teenAttributed $teenAttributed with teenContent false: private $private, read_email read $read',
    async ({ teenAttributed, private: isPrivate, read }) => {
      vi.spyOn(console, 'info').mockImplementation(() => {});
      await connectGmail();
      const h = harness({
        notice: { send: true, text: WRITTEN },
        classification: classified({ kind: 'new_event', teenContent: false, teenAttributed }),
      });
      h.ports.threadMessage = threadProactiveMessage;
      await expect(alert(h)).resolves.toBe('sent');

      const { conversationId, rows: stored } = await storedRows();
      expect(stored.map((row) => row.source)).toEqual([
        { kind: 'gmail', eventId: null, gmailMessageId: 'm1', private: isPrivate },
      ]);
      const { result, fetched } = await readEmail(conversationId);
      expect(result).toEqual(
        read
          ? { read: true, body: 'the email body', truncated: false }
          : { read: false, reason: 'private' },
      );
      expect(fetched).toEqual(read ? ['m1'] : []);
    },
  );

  // VIL-619 · CODE decides too. The model attributed this email to nobody, but its snippet
  // names the family's 13+ child. The 12-year-old row is the positive control: the same
  // email about a younger child keeps its pointer, its read and its offer.
  it.each([
    { ageInMonths: 160, private: true },
    { ageInMonths: 150, private: false },
  ])(
    'an email naming a child aged $ageInMonths months with teenAttributed false: private $private',
    async ({ ageInMonths, private: isPrivate }) => {
      vi.spyOn(console, 'info').mockImplementation(() => {});
      await connectGmail();
      const h = harness({
        notice: { send: true, text: WRITTEN },
        children: [{ id: CHILD_ID, name: 'Leo', ageInMonths }],
        classification: classified({
          kind: 'new_event',
          originalTime: null,
          newTime: '2026-10-02T13:00:00.000Z',
          teenContent: false,
          teenAttributed: false,
        }),
      });
      h.ports.threadMessage = threadProactiveMessage;
      await expect(alert(h)).resolves.toBe('sent');

      const { conversationId, rows: stored } = await storedRows();
      expect(stored.map((row) => row.source)).toEqual([
        { kind: 'gmail', eventId: null, gmailMessageId: 'm1', private: isPrivate },
      ]);
      const transcript = await loadTranscript(conversationId, db.database);
      expect(transcript.map((turn) => turn.role)).toEqual(
        isPrivate ? ['assistant'] : ['assistant', 'tool'],
      );
      const { result, fetched } = await readEmail(conversationId);
      expect(result.read).toBe(!isPrivate);
      expect(fetched).toEqual(isPrivate ? [] : ['m1']);
      const offers = await db.database
        .select()
        .from(schema.emailAlertOffers)
        .where(eq(schema.emailAlertOffers.familyId, family.familyId));
      expect(offers).toHaveLength(isPrivate ? 0 : 1);
      expect(h.writer.seen[0]?.offer).toBe(isPrivate ? null : 'add_to_week');
    },
  );

  // VIL-619 · RE-CHECKED AT READ. The alert went out while the child was 12, so the row is
  // not private. By the read they are 13 and the body names them: the body is withheld.
  // The child still 12 at the read is the positive control.
  it.each([
    { ageAtRead: 157, read: false },
    { ageAtRead: 150, read: true },
  ])(
    'a child who is $ageAtRead months old at the read, 12 at the alert: read $read',
    async ({ ageAtRead, read }) => {
      vi.spyOn(console, 'info').mockImplementation(() => {});
      await connectGmail();
      await seedChild(db.database, family.familyId, 'Leo', ageAtRead);
      const h = harness({
        notice: { send: true, text: WRITTEN },
        children: [{ id: CHILD_ID, name: 'Leo', ageInMonths: 155 }],
        classification: classified({ kind: 'new_event', teenContent: false }),
      });
      h.ports.threadMessage = threadProactiveMessage;
      await expect(alert(h)).resolves.toBe('sent');

      const { conversationId, rows: stored } = await storedRows();
      expect(stored.map((row) => row.source)).toEqual([
        { kind: 'gmail', eventId: null, gmailMessageId: 'm1', private: false },
      ]);
      const body = 'Leo has a dentist visit on Thursday at 4pm.';
      const { result } = await readEmail(conversationId, body);
      expect(result).toEqual(
        read ? { read: true, body, truncated: false } : { read: false, reason: 'private' },
      );
    },
  );

  it('a 13+ child keeps the snippet off the row and off the model transcript', async () => {
    const h = harness({
      notice: { send: true, text: 'Something about school was rescheduled.' },
      classification: classified({
        kind: 'new_event',
        title: 'a message about school',
        teenContent: true,
      }),
    });
    h.ports.threadMessage = threadProactiveMessage;
    await expect(alert(h)).resolves.toBe('sent');

    const conversationId = await resolveNoteConversation(
      family.familyId,
      channelSmsNoteKey(family.parentUserId),
      db.database,
    );
    const stored = await db.database
      .select({ content: schema.messages.content, source: schema.messages.source })
      .from(schema.messages)
      .where(eq(schema.messages.conversationId, conversationId as string));
    expect(stored[0]?.content).toBe('Something about school was rescheduled.');
    expect(stored[0]?.source).toEqual({
      kind: 'gmail',
      eventId: null,
      gmailMessageId: 'm1',
      private: true,
    });
    const transcript = await loadTranscript(conversationId as string, db.database);
    expect(transcript).toEqual([
      { role: 'assistant', content: 'Something about school was rescheduled.' },
    ]);
    expect(JSON.stringify(transcript)).not.toContain(ENVELOPE.snippet);
  });

  it('flag on: no passport sentence is composed or joined, and the stamp is unasked', async () => {
    vi.stubEnv('INTEREST_PASSPORT_ENABLED', 'true');
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    const line = vi.spyOn(passportCopy, 'composePassportLine');
    const integrationId = await seedIntegration(
      db.database,
      family.familyId,
      family.parentUserId,
      'gmail',
    );
    const childId = await seedChild(db.database, family.familyId, 'Mia', 40, undefined, NOW);
    const h = harness({
      notice: { send: true, text: WRITTEN },
      classification: classified({
        kind: 'booking_confirmation',
        title: 'Little Dragons Karate',
        childRef: childId,
        originalTime: null,
        newTime: null,
      }),
    });
    const result = await alertParentForEmail(
      db.database,
      {
        familyId: family.familyId,
        parentUserId: family.parentUserId,
        integrationId,
        messageId: 'm-karate',
        threadId: 't-m-karate',
        labelIds: ['INBOX'],
        envelope: {
          subject: 'Registration confirmed: Little Dragons Karate, Fall session, 12 weeks',
          from: 'Little Dragons <hello@dragons.example>',
          snippet: 'You are registered for Little Dragons Karate.',
          receivedAt: '2026-09-17T14:00:00.000Z',
        },
        timeZone: 'America/Toronto',
        now: NOW,
      },
      h.ports,
    );
    expect(result.alert).toBe('sent');
    expect(line).not.toHaveBeenCalled();
    expect(h.transport.sent[0]?.body).toBe(WRITTEN);
    expect(h.threaded[0]?.body).toBe(WRITTEN);
    const rows = await db.database
      .select({ askedAt: schema.kidInterests.askedAt })
      .from(schema.kidInterests)
      .where(eq(schema.kidInterests.familyId, family.familyId));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.askedAt).toBeNull();
  });
});

/**
 * VIL-619 · ENDING THE ADULT'S ACCESS LEAVES NO SENDER WORDS BEHIND. Neither door edits the
 * thread: a disconnect ends the keys and a departure ends the seat, and the adult's thread
 * rows stay for the audit trail. So what is left there is whatever the alert stored, and
 * it must already hold none of the sender's words.
 */
describe('after a Gmail disconnect or a co-parent departure', () => {
  const WRITTEN = 'Saturday swim is off this week.';

  const disconnectPorts: GoogleDisconnectPorts = {
    revoker: { revoke: async () => ({ outcome: 'revoked' }) },
    google: { request: async () => ({ ok: true, status: 204, json: async () => ({}) }) },
    tokenFetch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ access_token: 'ya29.fresh' }),
    }),
    env: {},
    now: () => NOW,
  };

  async function alertTo(parentUserId: string): Promise<void> {
    await saveConnection(db.database, {
      familyId: family.familyId,
      userId: parentUserId,
      provider: 'gmail',
      scopes: [...CONNECTOR_SCOPES.gmail],
      tokens: { accessToken: 'ya29.mail', refreshToken: '1//mail-r' },
      googleAccountKey: `account-of-${parentUserId}`,
    });
    const h = harness({ notice: { send: true, text: WRITTEN } });
    h.ports.threadMessage = threadProactiveMessage;
    await expect(alertPair(h, 'm1', { parentUserId })).resolves.toMatchObject({ alert: 'sent' });
  }

  async function threadOf(parentUserId: string): Promise<string> {
    const conversationId = (await resolveNoteConversation(
      family.familyId,
      channelSmsNoteKey(parentUserId),
      db.database,
    )) as string;
    const rows = await db.database
      .select({ content: schema.messages.content, source: schema.messages.source })
      .from(schema.messages)
      .where(eq(schema.messages.conversationId, conversationId));
    expect(rows).toHaveLength(1);
    return JSON.stringify(rows);
  }

  function expectNoSenderWords(thread: string): void {
    expect(thread).toContain(WRITTEN);
    expect(thread).not.toContain(ENVELOPE.snippet);
    expect(thread).not.toContain(ENVELOPE.subject);
    expect(thread).not.toContain('info@riverside.example');
  }

  it('a Gmail disconnect leaves the parent’s thread with no sender words', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    await alertTo(family.parentUserId);

    await expect(
      disconnectGoogle(
        db.database,
        { familyId: family.familyId, userId: family.parentUserId, via: 'sms', named: 'gmail' },
        disconnectPorts,
      ),
    ).resolves.toMatchObject({ status: 'disconnected' });

    expectNoSenderWords(await threadOf(family.parentUserId));
  });

  it('a co-parent departure leaves the departing adult’s thread with no sender words', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const [co] = await db.database
      .insert(schema.users)
      .values({ externalAuthId: `sms:${family.familyId}:co`, name: 'Co Parent' })
      .returning({ id: schema.users.id });
    const coParentUserId = co?.id as string;
    await db.database
      .insert(schema.familyMembers)
      .values({ familyId: family.familyId, userId: coParentUserId, role: 'co_parent' });
    await alertTo(coParentUserId);

    await expect(
      departCoParent(
        db.database,
        { familyId: family.familyId, actorUserId: coParentUserId, now: NOW },
        disconnectPorts,
      ),
    ).resolves.toMatchObject({ outcome: 'departed' });

    expectNoSenderWords(await threadOf(coParentUserId));
  });
});

describe('coach transcript before messages.source exists', () => {
  let old: TestDb;

  beforeAll(async () => {
    // 0212 is the next file after this name. The column is not added here.
    old = await createTestDb('0210_watched_spots_any_page.sql');
  });

  afterAll(async () => {
    await old.close();
  });

  it('reads and appends a coach turn when the source column is absent', async () => {
    const columns = await old.client.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'messages' AND column_name = 'source'",
    );
    expect(columns.rows).toEqual([]);

    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { familyId, parentUserId } = await seedFamily(old.database);
    const conversationId = await createConversation(familyId, old.database);
    await appendMessage(conversationId, 'user', 'What did it say', old.database);
    await appendMessage(conversationId, 'assistant', 'Saturday swim is off.', old.database);

    const transcript = await loadTranscript(conversationId, old.database);
    expect(transcript).toEqual([
      { role: 'user', content: 'What did it say' },
      { role: 'assistant', content: 'Saturday swim is off.' },
    ]);
    const withFiles = await loadTranscriptWithAttachments(conversationId, old.database);
    expect(withFiles).toEqual(transcript);

    const threaded = await threadProactiveMessage(old.database, {
      familyId,
      parentUserId,
      body: 'Notice only.',
      source: { kind: 'gmail', eventId: null, gmailMessageId: 'm-old', private: false },
    });
    expect(JSON.stringify(error.mock.calls)).toContain('messages_source_unavailable');

    const after = await loadTranscript(threaded, old.database);
    expect(after).toEqual([{ role: 'assistant', content: 'Notice only.' }]);
  });

  it('migration 0212 applies twice and leaves one jsonb source column', async () => {
    await old.applyMigration('0212_message_source.sql');
    await expect(old.applyMigration('0212_message_source.sql')).resolves.toBeUndefined();
    const columns = await old.client.query<{ data_type: string }>(
      "SELECT data_type FROM information_schema.columns WHERE table_name = 'messages' AND column_name = 'source'",
    );
    expect(columns.rows).toEqual([{ data_type: 'jsonb' }]);
  });
});

describe('a quiet-hours hold is a debt, not a drop', () => {
  // 07:50 and 08:00 in Toronto (EDT). The gate is the port that knows quiet hours; these
  // tests are about what the sweep does with its answer before and after the window ends.
  const HELD_AT = new Date('2026-09-17T11:50:00.000Z');
  const MORNING = new Date('2026-09-17T12:00:00.000Z');
  const QUIET = { allowed: false, reason: 'quiet_hours' } as const;

  // The cadence decider takes the send out of this lane's hands when it is live; the
  // cadence case below turns it on, and every other case here is about the direct send.
  // A matched team schedule change is another lane's answer and reads a model client.
  beforeEach(() => {
    vi.stubEnv('PROACTIVE_CADENCE', 'off');
    vi.stubEnv('TEAM_SCHEDULE_CHANGES_ENABLED', '');
  });

  function sweepAt(h: Harness, now: Date, envelopes: GmailAlertEnvelope[] = []) {
    return alertParentForGmailSweep(
      db.database,
      {
        familyId: family.familyId,
        parentUserId: family.parentUserId,
        integrationId: INTEGRATION,
        seeding: false,
        envelopes,
        now,
      },
      h.ports,
    ).then((results) => results.map((r) => r.alert));
  }

  const HELD_ENVELOPE: GmailAlertEnvelope = {
    messageId: 'm1',
    threadId: 't-m1',
    labelIds: ['INBOX'],
    ...ENVELOPE,
    receivedAt: '2026-09-17T11:49:00.000Z',
  };

  function holdRows() {
    return db.database
      .select()
      .from(schema.emailAlertHolds)
      .where(eq(schema.emailAlertHolds.integrationId, INTEGRATION));
  }

  async function holdAudit() {
    return (await auditRows())
      .filter((r) => r.targetTable === 'email_alert_holds')
      .sort(
        (a, b) =>
          a.occurredAt.getTime() - b.occurredAt.getTime() ||
          a.actionTaken.localeCompare(b.actionTaken),
      )
      .map(({ actionTaken, audience, targetTable, targetId, after }) => ({
        actionTaken,
        audience,
        targetTable,
        targetId,
        after,
      }));
  }

  async function holdAt0750() {
    await expect(sweepAt(harness({ verdict: QUIET }), HELD_AT, [HELD_ENVELOPE])).resolves.toEqual([
      'gate_refused:quiet_hours',
    ]);
  }

  it('an email held for quiet hours stays unsent after the old window ends', async () => {
    await holdAt0750();
    const [open] = await holdRows();
    expect(open).toMatchObject({ messageId: 'm1', heldAt: HELD_AT, closedAt: null, outcome: null });
    await expect(holdAudit()).resolves.toEqual([
      {
        actionTaken: 'email_alert_held',
        audience: family.parentUserId,
        targetTable: 'email_alert_holds',
        targetId: open?.id,
        after: { reason: 'quiet_hours' },
      },
    ]);

    const morning = harness();
    await expect(sweepAt(morning, MORNING)).resolves.toEqual(['hold_waiting']);
    expect(morning.rereads).toEqual([]);
    expect(morning.transport.sent).toEqual([]);
    await expect(holdRows()).resolves.toMatchObject([{ closedAt: null, outcome: null }]);
    expect((await holdAudit()).map((r) => [r.actionTaken, r.after])).toEqual([
      ['email_alert_held', { reason: 'quiet_hours' }],
    ]);
    expect((await auditRows()).filter((r) => r.actionTaken === 'email_alert_sent')).toHaveLength(0);
  });

  it('a send pause keeps the debt open, and the sweep after the pause still sends', async () => {
    const paused = { allowed: false, reason: 'sends_paused' } as const;
    await expect(sweepAt(harness({ verdict: paused }), HELD_AT, [HELD_ENVELOPE])).resolves.toEqual([
      'gate_refused:sends_paused',
    ]);
    const still = harness({ verdict: paused });
    await expect(sweepAt(still, new Date('2026-09-17T11:55:00.000Z'))).resolves.toEqual([
      'hold_waiting',
    ]);
    expect(still.rereads).toEqual([]);
    await expect(holdRows()).resolves.toMatchObject([{ closedAt: null, outcome: null }]);

    const morning = harness();
    await expect(sweepAt(morning, MORNING)).resolves.toEqual(['sent']);
    expect(morning.transport.sent).toHaveLength(1);
  });

  it('still inside quiet hours, the debt waits without a Gmail read or a model call', async () => {
    await holdAt0750();
    const still = harness({ verdict: QUIET });
    await expect(sweepAt(still, new Date('2026-09-17T11:55:00.000Z'))).resolves.toEqual([
      'hold_waiting',
    ]);
    expect(still.rereads).toEqual([]);
    expect(still.classifyCalls).toBe(0);
    // One receipt for one hold, not one per sweep.
    expect((await ledgerRows()).filter((r) => r.status === 'suppressed_quiet_hours')).toHaveLength(
      1,
    );
    await expect(holdRows()).resolves.toMatchObject([{ closedAt: null, outcome: null }]);
  });

  it('a hold past the cutoff is closed as hold_expired and nothing is read or sent', async () => {
    await holdAt0750();
    const stale = new Date(HELD_AT.getTime() + (EMAIL_ALERT_HOLD_MAX_HOURS + 1) * 3_600_000);
    const h = harness();
    await expect(sweepAt(h, stale)).resolves.toEqual(['hold_expired']);
    expect(h.rereads).toEqual([]);
    expect(h.classifyCalls).toBe(0);
    expect(h.transport.sent).toEqual([]);
    await expect(holdRows()).resolves.toMatchObject([{ closedAt: stale, outcome: 'hold_expired' }]);
  });

  it('a quiet-hours debt is not re-offered, so the writer is not asked again', async () => {
    await holdAt0750();
    const h = harness({ notice: { send: false, why: 'not_about_the_kids' } });
    await expect(sweepAt(h, MORNING)).resolves.toEqual(['hold_waiting']);
    expect(h.writer.seen).toHaveLength(0);
    expect(h.transport.sent).toEqual([]);
    await expect(holdRows()).resolves.toMatchObject([{ closedAt: null, outcome: null }]);
  });

  it('a quiet-hours debt stays open when the mailbox or enrolment would have closed a re-offer', async () => {
    await holdAt0750();
    const gone = harness({ reread: null });
    await expect(sweepAt(gone, MORNING)).resolves.toEqual(['hold_waiting']);
    expect(gone.classifyCalls).toBe(0);
    await expect(holdRows()).resolves.toMatchObject([{ closedAt: null, outcome: null }]);

    INTEGRATION = randomUUID();
    await holdAt0750();
    const stopped = harness({ verdict: { allowed: false, reason: 'not_enrolled' } });
    await expect(sweepAt(stopped, MORNING)).resolves.toEqual(['hold_waiting']);
    expect(stopped.rereads).toEqual([]);
    await expect(holdRows()).resolves.toMatchObject([{ closedAt: null, outcome: null }]);
  });

  it('a quiet-hours debt stays unsent, and new mail on the same sweep still alerts', async () => {
    await holdAt0750();
    const h = harness({ reread: 'throws' });
    const fresh = { ...HELD_ENVELOPE, messageId: 'm2', threadId: 't-m2' };
    await expect(sweepAt(h, MORNING, [fresh])).resolves.toEqual(['hold_waiting', 'sent']);
    expect(h.rereads).toEqual([]);
    await expect(holdRows()).resolves.toMatchObject([{ messageId: 'm1', closedAt: null }]);
  });

  it('a consent hold is an answer, not a wait: it writes no debt', async () => {
    const h = harness({ verdict: { allowed: false, reason: 'no_watch_consent' } });
    await expect(sweepAt(h, HELD_AT, [HELD_ENVELOPE])).resolves.toEqual([
      'gate_refused:no_watch_consent',
    ]);
    await expect(holdRows()).resolves.toEqual([]);
    await expect(holdAudit()).resolves.toEqual([]);
  });

  it("a stored quiet window does not release a quiet-hours debt", async () => {
    await holdAt0750();
    await db.database.insert(schema.loopPrefs).values({
      userId: family.parentUserId,
      quietHoursStart: '21:00:00',
      quietHoursEnd: '09:00:00',
    });

    const early = harness();
    await expect(sweepAt(early, new Date('2026-09-17T12:30:00.000Z'))).resolves.toEqual([
      'hold_waiting',
    ]);
    expect(early.rereads).toEqual([]);
    expect(early.transport.sent).toEqual([]);

    const nine = new Date('2026-09-17T13:00:00.000Z');
    const h = harness();
    await expect(sweepAt(h, nine)).resolves.toEqual(['hold_waiting']);
    expect(h.transport.sent).toEqual([]);
    await expect(holdRows()).resolves.toMatchObject([{ closedAt: null, outcome: null }]);
  });

  it('a quiet-hours debt is not sent on a later sweep, including after a restart', async () => {
    await holdAt0750();
    const morning = harness();
    await expect(sweepAt(morning, MORNING)).resolves.toEqual(['hold_waiting']);
    expect(morning.transport.sent).toEqual([]);
    await expect(holdRows()).resolves.toMatchObject([{ closedAt: null, outcome: null }]);

    const restarted = harness();
    const next = new Date(MORNING.getTime() + 15 * 60_000);
    await expect(sweepAt(restarted, next)).resolves.toEqual(['hold_waiting']);
    expect(restarted.transport.sent).toEqual([]);
    await expect(holdRows()).resolves.toMatchObject([{ closedAt: null, outcome: null }]);
  });

  it('with the cadence decider live, a quiet-hours debt is still left unsent', async () => {
    await holdAt0750();
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    const waiting = harness({ verdict: QUIET });
    await expect(sweepAt(waiting, new Date('2026-09-17T11:59:00.000Z'))).resolves.toEqual([
      'hold_waiting',
    ]);
    expect(waiting.rereads).toEqual([]);

    const morning = harness();
    await expect(sweepAt(morning, MORNING)).resolves.toEqual(['hold_waiting']);
    expect(morning.transport.sent).toEqual([]);
    const queued = await db.database
      .select({ dedupeKey: schema.proactiveCandidates.dedupeKey })
      .from(schema.proactiveCandidates)
      .where(eq(schema.proactiveCandidates.familyId, family.familyId));
    expect(queued).toEqual([]);
    await expect(holdRows()).resolves.toMatchObject([{ closedAt: null, outcome: null }]);
  });

  it('a quiet-hours hold survives the process that wrote it and stays unsent', async () => {
    await holdAt0750();
    const rowsBefore = await holdRows();
    expect(rowsBefore).toHaveLength(1);

    const afterRestart = harness();
    await expect(sweepAt(afterRestart, MORNING)).resolves.toEqual(['hold_waiting']);
    expect(afterRestart.rereads).toEqual([]);
    expect(afterRestart.transport.sent).toEqual([]);
    await expect(holdRows()).resolves.toMatchObject([{ closedAt: null, outcome: null }]);
  });

  describe('through the production chokepoint', () => {
    async function enrol(timezone: string | null = 'America/Toronto') {
      if (timezone !== null) {
        await db.database
          .update(schema.users)
          .set({ timezone })
          .where(eq(schema.users.id, family.parentUserId));
      }
      // The pglite instance is shared and a live phone is unique across it.
      await db.database
        .delete(schema.parentChannels)
        .where(eq(schema.parentChannels.phoneE164Hash, phoneBlindIndex(PHONE)));
      await db.database.insert(schema.parentChannels).values({
        userId: family.parentUserId,
        familyId: family.familyId,
        kind: 'sms',
        phoneE164Encrypted: encryptString(PHONE),
        phoneE164Hash: phoneBlindIndex(PHONE),
        verifiedAt: HELD_AT,
      });
      await recordWatchConsent(
        db.database,
        {
          familyId: family.familyId,
          userId: family.parentUserId,
          granted: true,
          verbatimReply: 'yes',
          interpretation: 'the parent said yes to being watched',
          channelMessageId: null,
        },
        HELD_AT,
      );
    }

    it('the production gate sends at 07:50, with no quiet-hours debt', async () => {
      await enrol();
      const arrived = harness({ productionGate: true });
      await expect(sweepAt(arrived, HELD_AT, [HELD_ENVELOPE])).resolves.toEqual(['sent']);
      expect(arrived.transport.sent).toHaveLength(1);
      await expect(holdRows()).resolves.toEqual([]);
    });

    // Toronto is UTC-5 in winter and UTC-4 in summer, so the instant 08:00 local moves by
    // an hour across the change. A debt read on a fixed offset would wake an hour early or
    // an hour late on the morning after the clocks move.
    it.each([
      {
        name: 'the night the clocks spring forward',
        heldAt: '2027-03-14T03:00:00.000Z',
        waits: ['2027-03-14T11:00:00.000Z', '2027-03-14T11:59:00.000Z'],
        sendsAt: '2027-03-14T12:00:00.000Z',
      },
      {
        name: 'a hold at 07:50 on the morning the clocks spring forward',
        heldAt: '2027-03-14T11:50:00.000Z',
        waits: [],
        sendsAt: '2027-03-14T12:00:00.000Z',
      },
      {
        name: 'the night the clocks fall back',
        heldAt: '2026-11-01T02:00:00.000Z',
        waits: ['2026-11-01T12:00:00.000Z', '2026-11-01T12:59:00.000Z'],
        sendsAt: '2026-11-01T13:00:00.000Z',
      },
      {
        name: 'a hold at 07:50 on the morning the clocks fall back',
        heldAt: '2026-11-01T12:50:00.000Z',
        waits: [],
        sendsAt: '2026-11-01T13:00:00.000Z',
      },
    ])('across a clock change, $name: sends when it arrives', async (c) => {
      await enrol();
      const heldAt = new Date(c.heldAt);
      const classification = classified({
        originalTime: new Date(heldAt.getTime() + 6 * 86_400_000).toISOString(),
      });
      const held: GmailAlertEnvelope = {
        messageId: 'm1',
        threadId: 't-m1',
        labelIds: ['INBOX'],
        ...ENVELOPE,
        receivedAt: new Date(heldAt.getTime() - 60_000).toISOString(),
      };
      const arrived = harness({ productionGate: true, classification });
      await expect(sweepAt(arrived, heldAt, [held])).resolves.toEqual(['sent']);
      expect(arrived.transport.sent).toHaveLength(1);
      await expect(holdRows()).resolves.toEqual([]);

      const later = harness({ productionGate: true, classification, reread: held });
      await expect(sweepAt(later, new Date(heldAt.getTime() + 15 * 60_000))).resolves.toEqual([]);
      expect(later.transport.sent).toEqual([]);
    });

    it('a family with no timezone on file is sent on arrival', async () => {
      vi.stubEnv('FAMILY_TZ_RESOLVE_ENABLED', '');
      await enrol(null);
      const [parent] = await db.database
        .select({ timezone: schema.users.timezone, resolved: schema.users.resolvedTimezone })
        .from(schema.users)
        .where(eq(schema.users.id, family.parentUserId));
      expect(parent).toEqual({ timezone: 'UTC', resolved: null });

      const heldAt = new Date('2026-09-17T07:50:00.000Z');
      const classification = classified();
      const arrived = harness({ productionGate: true, classification });
      await expect(
        sweepAt(arrived, heldAt, [{ ...HELD_ENVELOPE, receivedAt: '2026-09-17T07:49:00.000Z' }]),
      ).resolves.toEqual(['sent']);
      expect(arrived.transport.sent).toHaveLength(1);
      await expect(holdRows()).resolves.toEqual([]);
    });

    it('with the zone resolver on and no stored zone, the email is sent on arrival', async () => {
      vi.stubEnv('FAMILY_TZ_RESOLVE_ENABLED', 'true');
      await enrol(null);
      const classification = classified();
      const arrived = harness({ productionGate: true, classification });
      await expect(sweepAt(arrived, HELD_AT, [HELD_ENVELOPE])).resolves.toEqual(['sent']);
      expect(arrived.transport.sent).toHaveLength(1);
      await expect(holdRows()).resolves.toEqual([]);
    });

    it('never a cold text: a quiet-hours debt is left unsent even when the channel is gone', async () => {
      await holdAt0750();
      const morning = harness({ productionGate: true });
      await expect(sweepAt(morning, MORNING)).resolves.toEqual(['hold_waiting']);
      expect(morning.rereads).toEqual([]);
      expect(morning.transport.sent).toEqual([]);
      await expect(holdRows()).resolves.toMatchObject([{ closedAt: null, outcome: null }]);
    });

    it('an email that arrives at 2:29 AM local is sent immediately, with no quiet-hours hold', async () => {
      await enrol();
      await db.database.insert(schema.loopPrefs).values({
        userId: family.parentUserId,
        quietHoursStart: '21:30:00',
        quietHoursEnd: '07:30:00',
      });
      // 02:29 in Toronto on 22 Dec 2026 (EST).
      const arrived = new Date('2026-12-22T07:29:00.000Z');
      const envelope: GmailAlertEnvelope = {
        ...HELD_ENVELOPE,
        receivedAt: '2026-12-22T07:28:00.000Z',
      };
      const h = harness({
        productionGate: true,
        classification: classified({ originalTime: '2026-12-22T18:00:00.000Z' }),
      });
      await expect(sweepAt(h, arrived, [envelope])).resolves.toEqual(['sent']);
      expect(h.transport.sent).toHaveLength(1);
      await expect(holdRows()).resolves.toEqual([]);
      expect((await ledgerRows()).filter((r) => r.status === 'suppressed_quiet_hours')).toEqual([]);
    });

    it('an open quiet-hours email hold is left unsent', async () => {
      await enrol();
      const heldAt = new Date('2026-12-22T07:29:00.000Z');
      const [receipt] = await db.database
        .insert(schema.channelMessages)
        .values({
          familyId: family.familyId,
          parentUserId: family.parentUserId,
          channel: 'sms',
          direction: 'out',
          category: 'email_alert',
          templateKey: EMAIL_ALERT_TEMPLATE_KEY,
          dedupeKey: null,
          status: 'suppressed_quiet_hours',
        })
        .returning({ id: schema.channelMessages.id });
      if (!receipt) throw new Error('receipt insert returned no row');
      await db.database.insert(schema.emailAlertHolds).values({
        channelMessageId: receipt.id,
        integrationId: INTEGRATION,
        messageId: 'm-held',
        heldAt,
      });

      const later = harness({ productionGate: true });
      await expect(sweepAt(later, new Date('2026-12-22T13:00:00.000Z'))).resolves.toEqual([
        'hold_waiting',
      ]);
      expect(later.rereads).toEqual([]);
      expect(later.transport.sent).toEqual([]);
      await expect(holdRows()).resolves.toMatchObject([
        { messageId: 'm-held', closedAt: null, outcome: null },
      ]);
    });
  });
});

/**
 * VIL-762 · the Nov 17 RAMI haircut went out twice (confirmation, then a reminder
 * in another thread, same instant). The Nov 18 Cookie Cutters visit started 15
 * minutes earlier and was not flagged. Names and streets here are the shape of
 * those visits, not the family's.
 */
describe('one alert per real appointment (VIL-762)', () => {
  const HAIRCUT = '2026-11-18T20:45:00.000Z';
  const COOKIE = '2026-11-18T20:30:00.000Z';
  const SWIM = '2026-11-19T15:00:00.000Z';
  const TOLD_AT = new Date('2026-11-17T13:23:00.000Z');
  const REMINDED_AT = new Date('2026-11-17T21:23:00.000Z');
  const CLASH_AT = new Date('2026-11-18T15:23:00.000Z');
  const FROM = 'RAMI Lounge <book@booksy.example>';

  function confirm(): SentinelClassification {
    return classified({
      kind: 'booking_confirmation',
      title: 'Kids haircut',
      originalTime: null,
      newTime: HAIRCUT,
      location: "RAMI's Lounge",
    });
  }

  function remind(): SentinelClassification {
    return classified({
      kind: 'reminder_only',
      title: "Sam's kids haircut",
      originalTime: HAIRCUT,
      newTime: null,
      location: "RAMI's Lounge",
    });
  }

  function cookie(): SentinelClassification {
    return classified({
      kind: 'booking_confirmation',
      title: 'KidsCut with Anyone',
      originalTime: null,
      newTime: COOKIE,
      location: 'Cookie Cutters',
    });
  }

  function swim(): SentinelClassification {
    return classified({
      kind: 'new_event',
      title: 'Parent and tot swim',
      originalTime: null,
      newTime: SWIM,
      location: 'the community pool',
    });
  }

  async function toldOnce(): Promise<void> {
    const h = harness({ classification: confirm() });
    await expect(
      alertPair(h, 'm-confirm', {
        threadId: 'thread-confirm',
        envelope: {
          subject: 'Your appointment is confirmed',
          from: FROM,
          snippet: 'Wednesday at 3:45',
          receivedAt: TOLD_AT.toISOString(),
        },
        now: TOLD_AT,
      }),
    ).resolves.toMatchObject({ alert: 'sent' });
    expect(h.judgments).toEqual([]);
    expect(h.transport.sent).toHaveLength(1);
  }

  it('flag off: the reminder in a second thread is sent again', async () => {
    await toldOnce();
    const second = harness({ classification: remind() });
    await expect(
      alertPair(second, 'm-remind', {
        threadId: 'thread-remind',
        envelope: {
          subject: 'Reminder',
          from: FROM,
          snippet: 'Wednesday at 3:45',
          receivedAt: REMINDED_AT.toISOString(),
        },
        now: REMINDED_AT,
      }),
    ).resolves.toMatchObject({ alert: 'sent' });
    expect(second.judgments).toEqual([]);
    expect(second.transport.sent).toHaveLength(1);
  });

  it('a trailing newline stays off and the reminder is sent again', async () => {
    vi.stubEnv(EMAIL_ALERT_ONCE_ENABLED_ENV, 'true\n');
    await toldOnce();
    const second = harness({ classification: remind() });
    await expect(
      alertPair(second, 'm-remind', {
        threadId: 'thread-remind',
        now: REMINDED_AT,
        envelope: {
          subject: 'Reminder',
          from: FROM,
          snippet: 'Wednesday at 3:45',
          receivedAt: REMINDED_AT.toISOString(),
        },
      }),
    ).resolves.toMatchObject({ alert: 'sent' });
    expect(second.judgments).toEqual([]);
  });

  it('flag on: the reminder is the same visit, so nothing else is sent', async () => {
    vi.stubEnv(EMAIL_ALERT_ONCE_ENABLED_ENV, 'true');
    await toldOnce();
    const second = harness({
      classification: remind(),
      judgment: (facts) => ({
        status: 'judged',
        judgment: { sameAs: facts.commitments[0]?.id ?? null, clashes: [] },
      }),
    });
    await expect(
      alertPair(second, 'm-remind', {
        threadId: 'thread-remind',
        now: REMINDED_AT,
        envelope: {
          subject: 'Reminder',
          from: FROM,
          snippet: 'Wednesday at 3:45',
          receivedAt: REMINDED_AT.toISOString(),
        },
      }),
    ).resolves.toMatchObject({ alert: 'same_appointment', booking: null });
    expect(second.transport.sent).toEqual([]);
    expect(second.writer.seen).toEqual([]);
    expect(second.judgments[0]?.email.when).toEqual({
      date: 'Wednesday, November 18, 2026',
      time: '3:45 PM',
    });
    expect(second.judgments[0]?.email.location).toBe("RAMI's Lounge");
    expect(second.judgments[0]?.commitments.map((item) => item.when?.time)).toEqual(['3:45 PM']);
    const audit = await auditRows();
    expect(audit.filter((row) => row.actionTaken === 'email_alert_same_appointment')).toHaveLength(
      1,
    );
    expect(audit.filter((row) => row.actionTaken === 'email_alert_sent')).toHaveLength(1);
  });

  it('a deleted calendar event is not a known commitment, so the reminder is news', async () => {
    vi.stubEnv(EMAIL_ALERT_ONCE_ENABLED_ENV, 'true');
    await db.database.insert(schema.familyEvents).values({
      familyId: family.familyId,
      title: 'Dolphin Aloha',
      startsAt: new Date(HAIRCUT),
      source: 'parent',
      deletedAt: new Date('2026-11-17T05:20:00.000Z'),
    });
    const second = harness({
      classification: remind(),
      judgment: (facts) => ({
        status: 'judged',
        judgment: { sameAs: facts.commitments[0]?.id ?? null, clashes: [] },
      }),
    });
    await expect(
      alertPair(second, 'm-remind-deleted', {
        threadId: 'thread-remind-deleted',
        now: REMINDED_AT,
        envelope: {
          subject: 'Reminder',
          from: FROM,
          snippet: 'Wednesday at 3:45',
          receivedAt: REMINDED_AT.toISOString(),
        },
      }),
    ).resolves.toMatchObject({ alert: 'sent' });
    expect(second.judgments).toEqual([]);
    expect(second.transport.sent).toHaveLength(1);
  });

  it('a booking whose linked calendar event was deleted is not a known commitment', async () => {
    vi.stubEnv(EMAIL_ALERT_ONCE_ENABLED_ENV, 'true');
    const [event] = await db.database
      .insert(schema.familyEvents)
      .values({
        familyId: family.familyId,
        title: 'Dolphin Aloha',
        startsAt: new Date(HAIRCUT),
        source: 'parent',
        deletedAt: new Date('2026-11-17T05:20:00.000Z'),
      })
      .returning({ id: schema.familyEvents.id });
    await db.database.insert(schema.activityBookings).values({
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      integrationId: INTEGRATION,
      messageId: 'm-linked-deleted',
      providerHost: 'sealife.example',
      title: 'Dolphin Aloha',
      firstSessionAt: new Date(HAIRCUT),
      channelMessageId: await channelRow(),
      eventId: event?.id,
    });
    const second = harness({
      classification: remind(),
      judgment: (facts) => ({
        status: 'judged',
        judgment: { sameAs: facts.commitments[0]?.id ?? null, clashes: [] },
      }),
    });
    await expect(
      alertPair(second, 'm-remind-linked', {
        threadId: 'thread-remind-linked',
        now: REMINDED_AT,
        envelope: {
          subject: 'Reminder',
          from: FROM,
          snippet: 'Wednesday at 3:45',
          receivedAt: REMINDED_AT.toISOString(),
        },
      }),
    ).resolves.toMatchObject({ alert: 'sent' });
    expect(second.judgments).toEqual([]);
  });

  it('an unlinked booking at a deleted event start is not a known commitment', async () => {
    vi.stubEnv(EMAIL_ALERT_ONCE_ENABLED_ENV, 'true');
    await db.database.insert(schema.familyEvents).values({
      familyId: family.familyId,
      title: 'Dolphin Aloha',
      startsAt: new Date(HAIRCUT),
      source: 'parent',
      deletedAt: new Date('2026-11-17T05:20:00.000Z'),
    });
    await db.database.insert(schema.activityBookings).values({
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      integrationId: INTEGRATION,
      messageId: 'm-unlinked-deleted',
      providerHost: 'sealife.example',
      title: 'Dolphin Aloha',
      firstSessionAt: new Date(HAIRCUT),
      channelMessageId: await channelRow(),
    });
    const second = harness({
      classification: remind(),
      judgment: (facts) => ({
        status: 'judged',
        judgment: { sameAs: facts.commitments[0]?.id ?? null, clashes: [] },
      }),
    });
    await expect(
      alertPair(second, 'm-remind-unlinked', {
        threadId: 'thread-remind-unlinked',
        now: REMINDED_AT,
        envelope: {
          subject: 'Reminder',
          from: FROM,
          snippet: 'Wednesday at 3:45',
          receivedAt: REMINDED_AT.toISOString(),
        },
      }),
    ).resolves.toMatchObject({ alert: 'sent' });
    expect(second.judgments).toEqual([]);
  });

  it('flag on: Cookie Cutters overlaps the haircut, and the text names that clash', async () => {
    vi.stubEnv(EMAIL_ALERT_ONCE_ENABLED_ENV, 'true');
    await toldOnce();
    await db.database.insert(schema.familyEvents).values({
      familyId: family.familyId,
      title: 'Toddler storytime',
      startsAt: new Date('2026-11-18T18:30:00.000Z'),
      endsAt: new Date('2026-11-18T19:00:00.000Z'),
      location: 'the library',
      source: 'parent',
    });
    const second = harness({
      classification: cookie(),
      judgment: (facts) => {
        const haircut = facts.commitments.find((item) => item.when?.time === '3:45 PM');
        return {
          status: 'judged',
          judgment: { sameAs: null, clashes: haircut === undefined ? [] : [haircut.id] },
        };
      },
    });
    const result = await alertPair(second, 'm-cookie', {
      threadId: 'thread-cookie',
      now: CLASH_AT,
      envelope: {
        subject: 'You are booked',
        from: 'Cookie Cutters <hello@cutters.example>',
        snippet: 'Wednesday at 3:30',
        receivedAt: CLASH_AT.toISOString(),
      },
    });
    expect(result.alert).toBe('sent');
    expect(second.judgments[0]?.commitments.map((item) => item.title).sort()).toEqual([
      'Kids haircut',
      'Toddler storytime',
    ]);
    expect(second.writer.seen[0]?.clashes?.map((item) => item.title)).toEqual(['Kids haircut']);
    expect(second.transport.sent[0]?.body).toBe(
      'Heads up about KidsCut with Anyone. It overlaps Kids haircut. Want me to add it?',
    );
  });

  it('flag on: a Thursday swim is neither the haircut nor a clash', async () => {
    vi.stubEnv(EMAIL_ALERT_ONCE_ENABLED_ENV, 'true');
    await toldOnce();
    const second = harness({
      classification: swim(),
      judgment: () => ({ status: 'judged', judgment: { sameAs: null, clashes: [] } }),
    });
    await expect(
      alertPair(second, 'm-swim', {
        threadId: 'thread-swim',
        now: CLASH_AT,
        envelope: {
          subject: 'Swim',
          from: 'The pool <hello@pool.example>',
          snippet: 'Thursday at 10',
          receivedAt: CLASH_AT.toISOString(),
        },
      }),
    ).resolves.toMatchObject({ alert: 'sent' });
    expect(second.judgments[0]?.commitments).toHaveLength(1);
    expect(second.writer.seen[0]?.clashes).toBeUndefined();
    expect(second.transport.sent[0]?.body).toBe(
      'Heads up about Parent and tot swim. Want me to add it?',
    );
  });

  it('flag on: a judgment that names an unknown id sends nothing', async () => {
    vi.stubEnv(EMAIL_ALERT_ONCE_ENABLED_ENV, 'true');
    await toldOnce();
    const second = harness({
      classification: remind(),
      judgment: () => ({ status: 'judged', judgment: { sameAs: 'not-handed-over', clashes: [] } }),
    });
    await expect(
      alertPair(second, 'm-remind', {
        threadId: 'thread-remind',
        now: REMINDED_AT,
        envelope: {
          subject: 'Reminder',
          from: FROM,
          snippet: 'Wednesday at 3:45',
          receivedAt: REMINDED_AT.toISOString(),
        },
      }),
    ).resolves.toMatchObject({ alert: 'appointment_unjudged' });
    expect(second.transport.sent).toEqual([]);
  });

  it('flag on: a judgment that throws sends nothing', async () => {
    vi.stubEnv(EMAIL_ALERT_ONCE_ENABLED_ENV, 'true');
    await toldOnce();
    const second = harness({ classification: remind(), judgmentThrows: true });
    await expect(
      alertPair(second, 'm-remind', {
        threadId: 'thread-remind',
        now: REMINDED_AT,
        envelope: {
          subject: 'Reminder',
          from: FROM,
          snippet: 'Wednesday at 3:45',
          receivedAt: REMINDED_AT.toISOString(),
        },
      }),
    ).resolves.toMatchObject({ alert: 'appointment_unjudged' });
    expect(second.transport.sent).toEqual([]);
    expect(second.writer.seen).toEqual([]);
  });

  async function channelRow(): Promise<string> {
    const [row] = await db.database
      .insert(schema.channelMessages)
      .values({
        familyId: family.familyId,
        parentUserId: family.parentUserId,
        channel: 'sms',
        direction: 'out',
        category: 'email_alert',
        status: 'sent',
      })
      .returning({ id: schema.channelMessages.id });
    if (!row) throw new Error('channel insert returned no row');
    return row.id;
  }

  it('a cancelled booking’s withdrawn offer is not still a commitment', async () => {
    vi.stubEnv(EMAIL_ALERT_ONCE_ENABLED_ENV, 'true');
    const told = await channelRow();
    await db.database.insert(schema.activityBookings).values({
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      integrationId: INTEGRATION,
      messageId: 'm-called-off',
      providerHost: 'booksy.example',
      title: 'Called-off class',
      firstSessionAt: new Date(HAIRCUT),
      channelMessageId: told,
      cancelledAt: TOLD_AT,
    });
    await db.database.insert(schema.emailAlertOffers).values({
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      integrationId: INTEGRATION,
      messageId: 'm-called-off',
      kind: 'booking_confirmation',
      title: 'Called-off class',
      startsAt: new Date(HAIRCUT),
      location: "RAMI's Lounge",
      channelMessageId: told,
      expiresAt: TOLD_AT,
    });
    const next = harness({
      classification: cookie(),
      judgment: () => ({ status: 'judged', judgment: { sameAs: null, clashes: [] } }),
    });
    await alertPair(next, 'm-cookie', {
      threadId: 'thread-cookie',
      now: CLASH_AT,
      envelope: {
        subject: 'You are booked',
        from: 'Cookie Cutters <hello@cutters.example>',
        snippet: 'Wednesday at 3:30',
        receivedAt: CLASH_AT.toISOString(),
      },
    });
    expect(next.judgments).toEqual([]);
  });

  it('a no to the calendar add still counts as the visit already told', async () => {
    vi.stubEnv(EMAIL_ALERT_ONCE_ENABLED_ENV, 'true');
    const told = await channelRow();
    const closed = await channelRow();
    await db.database.insert(schema.emailAlertOffers).values({
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      integrationId: INTEGRATION,
      messageId: 'm-declined',
      kind: 'new_event',
      title: 'Kids haircut',
      startsAt: new Date(HAIRCUT),
      location: "RAMI's Lounge",
      channelMessageId: told,
      expiresAt: new Date('2026-11-18T20:45:00.000Z'),
      resolvedAt: TOLD_AT,
      resolution: 'declined',
      resolvedChannelMessageId: closed,
    });
    const second = harness({
      classification: remind(),
      judgment: (facts) => ({
        status: 'judged',
        judgment: { sameAs: facts.commitments[0]?.id ?? null, clashes: [] },
      }),
    });
    await expect(
      alertPair(second, 'm-remind', {
        threadId: 'thread-remind',
        now: REMINDED_AT,
        envelope: {
          subject: 'Reminder',
          from: FROM,
          snippet: 'Wednesday at 3:45',
          receivedAt: REMINDED_AT.toISOString(),
        },
      }),
    ).resolves.toMatchObject({ alert: 'same_appointment' });
    expect(second.judgments[0]?.commitments.map((item) => item.title)).toEqual(['Kids haircut']);
  });

  it('an unanswered invite is not a commitment, and an accepted one is', async () => {
    vi.stubEnv(EMAIL_ALERT_ONCE_ENABLED_ENV, 'true');
    await db.database.insert(schema.familyEvents).values([
      {
        familyId: family.familyId,
        title: 'Unanswered invite',
        startsAt: new Date(HAIRCUT),
        source: 'parent',
        calendarStanding: 'invited',
      },
      {
        familyId: family.familyId,
        title: 'Accepted class',
        startsAt: new Date(HAIRCUT),
        source: 'parent',
        calendarStanding: 'accepted',
      },
    ]);
    const next = harness({
      classification: cookie(),
      judgment: () => ({ status: 'judged', judgment: { sameAs: null, clashes: [] } }),
    });
    await alertPair(next, 'm-cookie', {
      threadId: 'thread-cookie',
      now: CLASH_AT,
      envelope: {
        subject: 'You are booked',
        from: 'Cookie Cutters <hello@cutters.example>',
        snippet: 'Wednesday at 3:30',
        receivedAt: CLASH_AT.toISOString(),
      },
    });
    expect(next.judgments[0]?.commitments.map((item) => item.title)).toEqual(['Accepted class']);
  });

  it('a cancellation is not judged against the slot it frees', async () => {
    vi.stubEnv(EMAIL_ALERT_ONCE_ENABLED_ENV, 'true');
    await toldOnce();
    const cancel = harness({
      classification: classified({
        kind: 'cancellation',
        title: 'Kids haircut',
        originalTime: HAIRCUT,
        newTime: null,
        location: "RAMI's Lounge",
      }),
    });
    await expect(
      alertPair(cancel, 'm-cancel', {
        threadId: 'thread-cancel',
        now: CLASH_AT,
        envelope: {
          subject: 'Cancelled',
          from: FROM,
          snippet: 'Wednesday at 3:45 is off',
          receivedAt: CLASH_AT.toISOString(),
        },
      }),
    ).resolves.toMatchObject({ alert: 'sent' });
    expect(cancel.judgments).toEqual([]);
  });

  it('the other parent’s booking is not named in this parent’s alert', async () => {
    vi.stubEnv(EMAIL_ALERT_ONCE_ENABLED_ENV, 'true');
    const other = await seedFamily(db.database, 'other');
    const told = await channelRow();
    await db.database.insert(schema.activityBookings).values({
      familyId: family.familyId,
      parentUserId: other.parentUserId,
      integrationId: INTEGRATION,
      messageId: 'm-other',
      providerHost: 'booksy.example',
      title: 'Other parent booking',
      firstSessionAt: new Date(HAIRCUT),
      channelMessageId: told,
    });
    const next = harness({
      classification: cookie(),
      judgment: () => ({ status: 'judged', judgment: { sameAs: null, clashes: [] } }),
    });
    await alertPair(next, 'm-cookie', {
      threadId: 'thread-cookie',
      now: CLASH_AT,
      envelope: {
        subject: 'You are booked',
        from: 'Cookie Cutters <hello@cutters.example>',
        snippet: 'Wednesday at 3:30',
        receivedAt: CLASH_AT.toISOString(),
      },
    });
    expect(next.judgments).toEqual([]);
  });

  it('a 13+ child’s calendar row is not handed to the clash', async () => {
    vi.stubEnv(EMAIL_ALERT_ONCE_ENABLED_ENV, 'true');
    const teenId = await seedChild(db.database, family.familyId, 'Theo', 160);
    const samId = await seedChild(db.database, family.familyId, 'Sam', 48);
    await db.database.insert(schema.familyEvents).values([
      {
        familyId: family.familyId,
        childId: teenId,
        title: 'Theo therapy',
        startsAt: new Date(HAIRCUT),
        location: 'the clinic',
        source: 'parent',
      },
      {
        familyId: family.familyId,
        childId: samId,
        title: 'Sam swim',
        startsAt: new Date(SWIM),
        location: 'the pool',
        source: 'parent',
      },
    ]);
    const next = harness({
      children: [
        { id: teenId, name: 'Theo', ageInMonths: 160 },
        { id: samId, name: 'Sam', ageInMonths: 48 },
      ],
      classification: cookie(),
      judgment: () => ({ status: 'judged', judgment: { sameAs: null, clashes: [] } }),
    });
    await alertPair(next, 'm-cookie', {
      threadId: 'thread-cookie',
      now: CLASH_AT,
      envelope: {
        subject: 'You are booked',
        from: 'Cookie Cutters <hello@cutters.example>',
        snippet: 'Wednesday at 3:30',
        receivedAt: CLASH_AT.toISOString(),
      },
    });
    expect(next.judgments[0]?.commitments.map((item) => item.title)).toEqual(['Sam swim']);
    expect(JSON.stringify(next.judgments[0])).not.toContain('Theo');
    expect(JSON.stringify(next.judgments[0])).not.toContain('clinic');
  });

  describe('what the clash may name', () => {
    const COOKIE_ENVELOPE = {
      subject: 'You are booked',
      from: 'Cookie Cutters <hello@cutters.example>',
      snippet: 'Wednesday at 3:30',
      receivedAt: CLASH_AT.toISOString(),
    };

    function clashWith(title: string) {
      return (facts: AppointmentFacts): AppointmentRead => {
        const named = facts.commitments.find((item) => item.title === title);
        return {
          status: 'judged',
          judgment: { sameAs: null, clashes: named === undefined ? [] : [named.id] },
        };
      };
    }

    async function booking(over: {
      title: string;
      parentUserId?: string;
      eventId?: string;
      location?: string;
    }): Promise<void> {
      await db.database.insert(schema.activityBookings).values({
        familyId: family.familyId,
        parentUserId: over.parentUserId ?? family.parentUserId,
        integrationId: INTEGRATION,
        messageId: `m-${over.title}`,
        providerHost: 'provider.example',
        title: over.title,
        firstSessionAt: new Date(HAIRCUT),
        location: over.location ?? null,
        channelMessageId: await channelRow(),
        ...(over.eventId === undefined ? {} : { eventId: over.eventId }),
      });
    }

    async function calendarRow(over: {
      title: string;
      childId?: string;
      sensitive?: boolean;
      location?: string;
    }): Promise<string> {
      const [row] = await db.database
        .insert(schema.familyEvents)
        .values({
          familyId: family.familyId,
          title: over.title,
          startsAt: new Date(HAIRCUT),
          location: over.location ?? null,
          source: 'parent',
          sensitive: over.sensitive ?? false,
          ...(over.childId === undefined ? {} : { childId: over.childId }),
        })
        .returning({ id: schema.familyEvents.id });
      if (!row) throw new Error('family event insert returned no row');
      return row.id;
    }

    it('a health event’s title and place never reach the judgment or the text', async () => {
      vi.stubEnv(EMAIL_ALERT_ONCE_ENABLED_ENV, 'true');
      const shot = await calendarRow({
        title: 'Allergy shot',
        sensitive: true,
        location: 'the allergy clinic',
      });
      await booking({
        title: 'Allergist follow-up',
        eventId: shot,
        location: 'the allergy clinic',
      });
      await calendarRow({ title: 'Toddler storytime', location: 'the library' });
      const next = harness({
        classification: cookie(),
        judgment: clashWith('Toddler storytime'),
      });
      const result = await alertPair(next, 'm-cookie', {
        threadId: 'thread-cookie',
        now: CLASH_AT,
        envelope: COOKIE_ENVELOPE,
      });
      expect(result.alert).toBe('sent');
      expect(next.judgments[0]?.commitments.map((item) => item.title)).toEqual([
        'Toddler storytime',
      ]);
      expect(next.judgments[0]?.commitments[0]?.location).toBe('the library');
      const told = JSON.stringify([next.judgments, next.writer.seen, next.transport.sent]);
      expect(told).not.toContain('Allerg');
      expect(told).not.toContain('allergy clinic');
      expect(next.transport.sent[0]?.body).toBe(
        'Heads up about KidsCut with Anyone. It overlaps Toddler storytime. Want me to add it?',
      );
    });

    it('a teen’s booking is not named, and one with no known child fails closed', async () => {
      vi.stubEnv(EMAIL_ALERT_ONCE_ENABLED_ENV, 'true');
      const teenId = await seedChild(db.database, family.familyId, 'Theo', 160);
      const samId = await seedChild(db.database, family.familyId, 'Sam', 48);
      const theoRow = await calendarRow({ title: 'Theo practice', childId: teenId });
      const samRow = await calendarRow({ title: 'Sam lesson', childId: samId });
      await booking({ title: 'Theo tutoring', eventId: theoRow, location: 'the study hall' });
      await booking({ title: 'Unattributed class', location: 'the rec centre' });
      await booking({ title: 'Sam lesson receipt', eventId: samRow, location: 'the pool' });
      const next = harness({
        children: [
          { id: teenId, name: 'Theo', ageInMonths: 160 },
          { id: samId, name: 'Sam', ageInMonths: 48 },
        ],
        classification: cookie(),
        judgment: clashWith('Sam lesson receipt'),
      });
      const result = await alertPair(next, 'm-cookie', {
        threadId: 'thread-cookie',
        now: CLASH_AT,
        envelope: COOKIE_ENVELOPE,
      });
      expect(result.alert).toBe('sent');
      expect(
        next.judgments[0]?.commitments.map((item) => `${item.title} / ${item.child}`).sort(),
      ).toEqual(['Sam lesson / Sam', 'Sam lesson receipt / Sam']);
      expect(JSON.stringify(next.judgments)).not.toContain('Theo');
      const told = JSON.stringify([next.judgments, next.writer.seen, next.transport.sent]);
      expect(told).not.toContain('Theo tutoring');
      expect(told).not.toContain('Theo practice');
      expect(told).not.toContain('study hall');
      expect(told).not.toContain('Unattributed');
      expect(told).not.toContain('rec centre');
      expect(next.transport.sent[0]?.body).toBe(
        'Heads up about KidsCut with Anyone. It overlaps Sam lesson receipt. Want me to add it?',
      );
    });

    it('with no child on record, a booking is not named', async () => {
      vi.stubEnv(EMAIL_ALERT_ONCE_ENABLED_ENV, 'true');
      await booking({ title: 'Unattributed class' });
      await calendarRow({ title: 'Toddler storytime' });
      const next = harness({ children: [], classification: cookie() });
      await alertPair(next, 'm-cookie', {
        threadId: 'thread-cookie',
        now: CLASH_AT,
        envelope: COOKIE_ENVELOPE,
      });
      expect(next.judgments[0]?.commitments.map((item) => item.title)).toEqual([
        'Toddler storytime',
      ]);
    });

    it('the other parent’s booking and offer are not named, this parent’s booking is', async () => {
      vi.stubEnv(EMAIL_ALERT_ONCE_ENABLED_ENV, 'true');
      const other = await seedFamily(db.database, 'other');
      await booking({ title: 'Own booking', location: 'the gym' });
      await booking({
        title: 'Other parent booking',
        parentUserId: other.parentUserId,
        location: 'the far rink',
      });
      await db.database.insert(schema.emailAlertOffers).values({
        familyId: family.familyId,
        parentUserId: other.parentUserId,
        integrationId: INTEGRATION,
        messageId: 'm-other-offer',
        kind: 'new_event',
        title: 'Other parent offer',
        startsAt: new Date(HAIRCUT),
        location: 'the far studio',
        channelMessageId: await channelRow(),
        expiresAt: new Date(HAIRCUT),
      });
      const next = harness({ classification: cookie(), judgment: clashWith('Own booking') });
      const result = await alertPair(next, 'm-cookie', {
        threadId: 'thread-cookie',
        now: CLASH_AT,
        envelope: COOKIE_ENVELOPE,
      });
      expect(result.alert).toBe('sent');
      expect(next.judgments[0]?.commitments.map((item) => item.title)).toEqual(['Own booking']);
      const told = JSON.stringify([next.judgments, next.writer.seen, next.transport.sent]);
      expect(told).not.toContain('Other parent');
      expect(told).not.toContain('far rink');
      expect(told).not.toContain('far studio');
      expect(next.transport.sent[0]?.body).toBe(
        'Heads up about KidsCut with Anyone. It overlaps Own booking. Want me to add it?',
      );
    });
  });
});

describe('a kid email under live cadence sends on arrival', () => {
  // 12:25 p.m. ET, Dec 2 2026. Next local morning is 8:00 a.m. ET Dec 3.
  const AT = new Date('2026-12-02T17:25:00.000Z');
  const TONIGHT = '2026-12-02T22:00:00.000Z';
  const NEXT_WEEK = '2026-12-09T22:00:00.000Z';
  const NOTICE = 'Holiday dinner is tonight, 5 to 7.';
  const RECEIVED = '2026-12-02T17:25:48.000Z';
  // 11:30 p.m. ET Dec 2, inside quiet hours, with tonight still before the next morning.
  const NIGHT = new Date('2026-12-03T04:30:00.000Z');
  const MORNING = new Date('2026-12-03T13:00:00.000Z');

  const ENVELOPE_TONIGHT: GmailAlertEnvelope = {
    messageId: 'm-dinner',
    threadId: 't-dinner',
    labelIds: ['INBOX'],
    subject: 'Reminder: Holiday dinner tonight',
    from: 'Cedar Grove EarlyON <hello@cedargrove-earlyon.example>',
    snippet: 'Holiday dinner tonight from 5 to 7.',
    receivedAt: RECEIVED,
  };

  beforeEach(() => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
  });

  function reminder(when: string): SentinelClassification {
    return classified({
      kind: 'reminder_only',
      title: 'Holiday dinner',
      originalTime: when,
      newTime: null,
    });
  }

  function candidates() {
    return db.database
      .select({
        dedupeKey: schema.proactiveCandidates.dedupeKey,
        worthlessAfter: schema.proactiveCandidates.worthlessAfter,
        what: schema.proactiveCandidates.what,
      })
      .from(schema.proactiveCandidates)
      .where(eq(schema.proactiveCandidates.familyId, family.familyId));
  }

  function holds() {
    return db.database
      .select()
      .from(schema.emailAlertHolds)
      .where(eq(schema.emailAlertHolds.integrationId, INTEGRATION));
  }

  function sweepAt(h: Harness, now: Date, envelopes: GmailAlertEnvelope[] = []) {
    return alertParentForGmailSweep(
      db.database,
      {
        familyId: family.familyId,
        parentUserId: family.parentUserId,
        integrationId: INTEGRATION,
        seeding: false,
        envelopes,
        now,
      },
      h.ports,
    ).then((results) => results.map((result) => result.alert));
  }

  it('sends a tonight reminder immediately: no candidate, one channel message', async () => {
    const h = harness({
      classification: reminder(TONIGHT),
      notice: { send: true, text: NOTICE },
    });
    await expect(
      alertPair(h, 'm-dinner', {
        now: AT,
        threadId: 't-dinner',
        envelope: {
          subject: ENVELOPE_TONIGHT.subject,
          from: ENVELOPE_TONIGHT.from,
          snippet: ENVELOPE_TONIGHT.snippet,
          receivedAt: RECEIVED,
        },
      }),
    ).resolves.toMatchObject({ alert: 'sent' });

    expect(h.transport.sent).toEqual([{ to: PHONE, body: NOTICE }]);
    expect(await candidates()).toEqual([]);
    const rows = await ledgerRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      category: 'email_alert',
      dedupeKey: emailAlertDedupeKey(INTEGRATION, 'm-dinner'),
      providerMessageId: 'fake-out-1',
      errorCode: null,
    });
  });

  it('sends next week immediately: no candidate, one channel message', async () => {
    const notice = 'Holiday dinner is next Wednesday, 5 to 7.';
    const h = harness({
      classification: reminder(NEXT_WEEK),
      notice: { send: true, text: notice },
    });
    await expect(
      alertPair(h, 'm-later', {
        now: AT,
        threadId: 't-later',
        envelope: {
          subject: 'Reminder: Holiday dinner next Wednesday',
          from: ENVELOPE_TONIGHT.from,
          snippet: 'Holiday dinner next Wednesday from 5 to 7.',
          receivedAt: RECEIVED,
        },
      }),
    ).resolves.toMatchObject({ alert: 'sent' });

    expect(h.transport.sent).toEqual([{ to: PHONE, body: notice }]);
    expect(await candidates()).toEqual([]);
    const rows = await ledgerRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      category: 'email_alert',
      dedupeKey: emailAlertDedupeKey(INTEGRATION, 'm-later'),
      providerMessageId: 'fake-out-1',
      errorCode: null,
    });
  });

  it('does not release an already-held alert when a later-date email arrives', async () => {
    const heldWhat = 'Montessori pickup moved.';
    const [held] = await db.database
      .insert(schema.proactiveCandidates)
      .values({
        familyId: family.familyId,
        parentUserId: family.parentUserId,
        kind: 'email_alert',
        category: 'email_alert',
        templateKey: EMAIL_ALERT_TEMPLATE_KEY,
        what: heldWhat,
        why: 'email_alert',
        sourceUrl: null,
        worthlessAfter: null,
        parentRequested: false,
        dedupeKey: 'email_alert:held-montessori',
        status: 'held',
        decision: 'hold',
        reason: 'unanswered streak',
        holdUntil: null,
      })
      .returning({ id: schema.proactiveCandidates.id });
    if (!held) throw new Error('held candidate insert returned no row');

    const notice = 'Holiday dinner is next Wednesday, 5 to 7.';
    const h = harness({
      classification: reminder(NEXT_WEEK),
      notice: { send: true, text: notice },
    });
    await expect(
      alertPair(h, 'm-later', {
        now: AT,
        threadId: 't-later',
        envelope: {
          subject: 'Reminder: Holiday dinner next Wednesday',
          from: ENVELOPE_TONIGHT.from,
          snippet: 'Holiday dinner next Wednesday from 5 to 7.',
          receivedAt: RECEIVED,
        },
      }),
    ).resolves.toMatchObject({ alert: 'sent' });

    expect(h.transport.sent).toEqual([{ to: PHONE, body: notice }]);
    expect(h.transport.sent.map((message) => message.body)).not.toContain(heldWhat);
    const [row] = await db.database
      .select({
        status: schema.proactiveCandidates.status,
        what: schema.proactiveCandidates.what,
        decision: schema.proactiveCandidates.decision,
      })
      .from(schema.proactiveCandidates)
      .where(eq(schema.proactiveCandidates.id, held.id));
    expect(row).toEqual({ status: 'held', what: heldWhat, decision: 'hold' });
  });

  it('a same-day reminder held for quiet hours stays unsent when the morning opens', async () => {
    const night = harness({
      classification: reminder(TONIGHT),
      verdict: { allowed: false, reason: 'quiet_hours' },
      notice: { send: true, text: NOTICE },
    });
    await expect(sweepAt(night, NIGHT, [ENVELOPE_TONIGHT])).resolves.toEqual([
      'gate_refused:quiet_hours',
    ]);
    expect(night.transport.sent).toEqual([]);
    expect(await candidates()).toEqual([]);
    await expect(holds()).resolves.toMatchObject([
      { messageId: 'm-dinner', closedAt: null, outcome: null },
    ]);

    const morning = harness({
      classification: reminder(TONIGHT),
      notice: { send: true, text: NOTICE },
      reread: ENVELOPE_TONIGHT,
    });
    await expect(sweepAt(morning, MORNING)).resolves.toEqual(['hold_waiting']);
    expect(morning.transport.sent).toEqual([]);
    await expect(holds()).resolves.toMatchObject([{ closedAt: null, outcome: null }]);
  });

  it('a replay of the same message does not send again', async () => {
    const first = harness({
      classification: reminder(TONIGHT),
      notice: { send: true, text: NOTICE },
    });
    await expect(
      alertPair(first, 'm-dinner', {
        now: AT,
        threadId: 't-dinner',
        envelope: {
          subject: ENVELOPE_TONIGHT.subject,
          from: ENVELOPE_TONIGHT.from,
          snippet: ENVELOPE_TONIGHT.snippet,
          receivedAt: RECEIVED,
        },
      }),
    ).resolves.toMatchObject({ alert: 'sent' });

    const replay = harness({
      classification: reminder(TONIGHT),
      notice: { send: true, text: NOTICE },
    });
    await expect(
      alertPair(replay, 'm-dinner', {
        now: new Date(AT.getTime() + 60_000),
        threadId: 't-dinner',
        envelope: {
          subject: ENVELOPE_TONIGHT.subject,
          from: ENVELOPE_TONIGHT.from,
          snippet: ENVELOPE_TONIGHT.snippet,
          receivedAt: RECEIVED,
        },
      }),
    ).resolves.toMatchObject({ alert: 'already_sent' });
    expect(replay.transport.sent).toEqual([]);
    expect(replay.classifyCalls).toBe(0);
    expect(await ledgerRows()).toHaveLength(1);
    expect(await candidates()).toEqual([]);
  });

  it('a second email about the same occasion does not send again', async () => {
    const first = harness({
      classification: reminder(TONIGHT),
      notice: { send: true, text: NOTICE },
    });
    await expect(
      alertPair(first, 'm-dinner', {
        now: AT,
        threadId: 't-dinner',
        envelope: {
          subject: ENVELOPE_TONIGHT.subject,
          from: ENVELOPE_TONIGHT.from,
          snippet: ENVELOPE_TONIGHT.snippet,
          receivedAt: RECEIVED,
        },
      }),
    ).resolves.toMatchObject({ alert: 'sent' });

    const again = harness({
      classification: reminder(TONIGHT),
      notice: { send: true, text: 'Holiday dinner is still tonight.' },
    });
    await expect(
      alertPair(again, 'm-dinner-2', {
        now: new Date(AT.getTime() + 60_000),
        threadId: 't-dinner',
        envelope: {
          subject: 'Re: Holiday dinner tonight',
          from: ENVELOPE_TONIGHT.from,
          snippet: 'Still on for 5 to 7.',
          receivedAt: '2026-12-02T17:26:48.000Z',
        },
      }),
    ).resolves.toMatchObject({ alert: 'already_sent' });
    expect(again.transport.sent).toEqual([]);
    expect(await ledgerRows()).toHaveLength(1);
  });
});
