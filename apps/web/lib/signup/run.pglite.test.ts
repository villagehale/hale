import { randomUUID } from 'node:crypto';
import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import {
  type MockInstance,
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { sentSignupText } from '~/lib/signup/sent-text.fixture';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import { browserUseApi } from './browser-use/client';
import {
  BrowserUseEngineThrew,
  type BrowserUseSignupResult,
  runBrowserUseSignup,
} from './browser-use/engine';
import { REGISTRATION_MONTHLY_SPEND_CAP_ENABLED_ENV } from './browser-use/flag';
import { recordBrowserUseProfile, storeProviderSession } from './browser-use/vault';
import { SHAREABLE_SIGNUP_FIELDS, signupProviderHost } from './consent';
import { authorizedSignupHandler } from './handler';
import {
  LINK_OAUTH_CLIENT_ID_ENV,
  LINK_OAUTH_CLIENT_SECRET_ENV,
  LINK_WALLET_SCOPES,
  STRIPE_PUBLISHABLE_KEY_ENV,
} from './link/client';
import { storeLinkWallet } from './link/vault';
import type { SignupOutcomeFacts } from './outcome-reply';
import { signupInfoPack } from './pack';
import type { ConnectorBookingResult } from './providers';
import {
  BROWSER_USE_REGISTRATION_RESERVE_USD,
  BROWSER_USE_RUN_ALLOWANCE_USD,
  runAuthorizedSignup,
} from './run';
import {
  askStamp,
  browserUseRegistrationSpendUsd,
  loadSignupIdentity,
  recordSignupOffer,
} from './store';
import { echoOutcomeWriter, renderEcho, stubConsentReader } from './test-models';
import type { PageSnapshot, SignupBrowser, SignupPage } from './types';

// The consent read and the reply are model calls. Tests stand in for both (no live calls).
vi.mock('./consent-reader', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./consent-reader')>();
  const { stubConsentReader } = await import('./test-models');
  return { ...actual, createSignupConsentReader: () => stubConsentReader() };
});
vi.mock('./outcome-reply', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./outcome-reply')>();
  const { echoOutcomeWriter } = await import('./test-models');
  return { ...actual, createSignupOutcomeWriter: () => echoOutcomeWriter() };
});

const NOW = new Date('2026-09-29T15:00:00.000Z');
const ORIGIN = 'http://127.0.0.1';
// Invented: no Canadian postal code starts with Z.
const POSTAL = 'Z9Z9Z9';

const SAFE: PageSnapshot = {
  href: `${ORIGIN}/register`,
  captcha: false,
  confirmed: false,
  priceCents: [],
  formText: '',
  waitingRoom: false,
  controls: [
    {
      name: 'child_first_name',
      type: 'text',
      required: true,
      label: 'Child first name',
      autocomplete: null,
      options: [],
    },
    {
      name: 'parent_email',
      type: 'email',
      required: true,
      label: 'Parent email',
      autocomplete: null,
      options: [],
    },
    {
      name: 'postal_code',
      type: 'text',
      required: true,
      label: 'Postal code',
      autocomplete: null,
      options: [],
    },
    {
      name: 'session',
      type: 'select',
      required: true,
      label: 'Session',
      autocomplete: null,
      options: [{ value: 'tue-1630', label: 'Tue 4:30', disabled: false }],
    },
  ],
};

function browserFor(first: PageSnapshot, afterSubmit?: PageSnapshot) {
  const calls = { opened: 0, submitted: 0 };
  const browser: SignupBrowser = {
    async open(): Promise<SignupPage> {
      calls.opened += 1;
      let submitted = false;
      return {
        async snapshot() {
          return submitted && afterSubmit ? afterSubmit : first;
        },
        async fill() {},
        async select() {},
        async continue() {},
        async submit() {
          calls.submitted += 1;
          submitted = true;
        },
        async close() {},
      };
    },
  };
  return { browser, calls };
}

function postedCall(fetchImpl: { mock: { calls: readonly unknown[] } }): [unknown, RequestInit] {
  const calls = fetchImpl.mock.calls as unknown as unknown[][];
  const call = calls[0];
  if (!call || call.length < 2) throw new Error('expected a sandbox fetch call');
  return [call[0], call[1] as RequestInit];
}

describe('authorized signup runner', () => {
  let db: TestDb;

  beforeAll(async () => {
    db = await createTestDb();
  });

  afterAll(async () => {
    await db.close();
  });

  beforeEach(() => {
    vi.stubEnv('AUTHORIZED_SIGNUP_ENABLED', 'on');
    vi.stubEnv('REGISTRATION_PREFLIGHT_ENABLED', '');
    vi.stubEnv('BROWSER_USE_SIGNUP_ENABLED', '');
    vi.stubEnv('FAMILY_TZ_RESOLVE_ENABLED', '');
    vi.stubEnv('BOOKING_REFERENCE_CONNECTOR_ENABLED', '');
    vi.stubEnv('BOOKING_REFERENCE_CONNECTOR_BASE_URL', '');
  });

  async function familyWithOffer(input: {
    ageMonths: number;
    sessions?: {
      id: string;
      label: string;
      startsAt: string;
      endsAt: string;
      full: boolean;
      priceCents: number | null;
    }[];
    url?: string;
    approvedPriceCents?: number | null;
  }) {
    const seeded = await seedFamily(db.database);
    await db.database
      .update(schema.families)
      .set({ postalCode: POSTAL })
      .where(eq(schema.families.id, seeded.familyId));
    const childId = await seedChild(
      db.database,
      seeded.familyId,
      'Ada',
      input.ageMonths,
      undefined,
      NOW,
    );
    const stored = await recordSignupOffer(db.database, {
      familyId: seeded.familyId,
      childId,
      parentUserId: seeded.parentUserId,
      activityKey: 'swim-parent-tot',
      registrationUrl: input.url ?? `${ORIGIN}/register`,
      sessions: input.sessions ?? [
        {
          id: 'tue-1630',
          label: 'Tue 4:30',
          startsAt: '2026-10-06T20:30:00.000Z',
          endsAt: '2026-10-06T21:15:00.000Z',
          full: false,
          priceCents: null,
        },
      ],
      approvedPriceCents: input.approvedPriceCents ?? null,
      now: NOW,
    });
    if (!stored.ok) throw new Error(stored.reason);
    // The coach's reply carrying the offer went out, so the parent's next yes is its.
    const keep = await askStamp(db.database, {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      offerIds: [stored.id],
    })();
    await keep(await sentSignupText(db.database, seeded));
    return { ...seeded, childId };
  }

  async function addOffer(
    seeded: { familyId: string; parentUserId: string; childId: string },
    url: string,
    activityKey = `swim-parent-tot-${randomUUID().slice(0, 8)}`,
  ) {
    const stored = await recordSignupOffer(db.database, {
      familyId: seeded.familyId,
      childId: seeded.childId,
      parentUserId: seeded.parentUserId,
      activityKey,
      registrationUrl: url,
      sessions: [
        {
          id: 'tue-1630',
          label: 'Tue 4:30',
          startsAt: '2026-10-06T20:30:00.000Z',
          endsAt: '2026-10-06T21:15:00.000Z',
          full: false,
          priceCents: null,
        },
      ],
      approvedPriceCents: null,
      now: NOW,
    });
    if (!stored.ok) throw new Error(stored.reason);
    const keep = await askStamp(db.database, {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      offerIds: [stored.id],
    })();
    await keep(await sentSignupText(db.database, seeded));
  }

  /** The parent's text as stored in their own 1:1 thread, the only place a yes counts. */
  async function oneToOne(
    seeded: { familyId: string; parentUserId: string },
    body = 'Yes, sign us up',
  ): Promise<string> {
    const [row] = await db.database
      .insert(schema.channelMessages)
      .values({
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        channel: 'imessage',
        direction: 'in',
        category: 'reply',
        status: 'delivered',
        body,
        inGroup: false,
        sentAt: NOW,
      })
      .returning({ id: schema.channelMessages.id });
    if (!row) throw new Error('oneToOne: insert returned no row');
    return row.id;
  }

  async function audits(familyId: string): Promise<string> {
    const rows = await db.database
      .select({ after: schema.auditLog.after, actionTaken: schema.auditLog.actionTaken })
      .from(schema.auditLog)
      .where(eq(schema.auditLog.familyId, familyId));
    return JSON.stringify(rows);
  }

  it('does not open a browser for a bare yes', async () => {
    const seeded = await familyWithOffer({ ageMonths: 36 });
    const { browser, calls } = browserFor(SAFE, { ...SAFE, confirmed: true });
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        body: 'yes',
        inboundChannelMessageId: null,
        existingThread: true,
        now: NOW,
      },
      { browser },
    );
    expect(result.claimed).toBe(false);
    expect(calls.opened).toBe(0);
  });

  it('reads consent with the model in any language and script, beside the offer', async () => {
    for (const body of ['好的，帮我们报名吧', '네, 등록해 주세요', 'go ahead and book it']) {
      const seeded = await familyWithOffer({ ageMonths: 36 });
      const { browser, calls } = browserFor(SAFE, { ...SAFE, confirmed: true });
      const consentReader = stubConsentReader(() => ({ verdict: 'consent', sessionId: null }));
      const outcomeWriter = echoOutcomeWriter();
      const result = await runAuthorizedSignup(
        db.database,
        {
          familyId: seeded.familyId,
          parentUserId: seeded.parentUserId,
          body,
          inboundChannelMessageId: await oneToOne(seeded, body),
          existingThread: true,
          now: NOW,
        },
        { browser, consentReader, outcomeWriter },
      );
      expect(consentReader.calls).toEqual([body]);
      expect(result.outcome).toBe('completed');
      expect(calls.submitted).toBe(1);
      expect(outcomeWriter.facts[0]).toMatchObject({ outcome: 'completed', confirmed: true });
    }
  });

  it('asks the clarifying question and opens no browser when the reply is unclear', async () => {
    const seeded = await familyWithOffer({ ageMonths: 36 });
    const { browser, calls } = browserFor(SAFE);
    const outcomeWriter = echoOutcomeWriter();
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        body: 'hmm maybe, is it the Tuesday one?',
        inboundChannelMessageId: await oneToOne(seeded),
        existingThread: true,
        now: NOW,
      },
      {
        browser,
        outcomeWriter,
        consentReader: stubConsentReader(() => ({
          verdict: 'unclear',
          question: 'Want me to book the Tue 4:30 session?',
        })),
      },
    );
    expect(result).toMatchObject({ claimed: true, outcome: 'clarify', deliverOnThread: true });
    expect(outcomeWriter.facts[0]).toMatchObject({
      outcome: 'clarify',
      confirmed: false,
      question: 'Want me to book the Tue 4:30 session?',
    });
    expect(calls.opened).toBe(0);
    const [offer] = await db.database
      .select({ status: schema.authorizedSignupOffers.status })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.familyId, seeded.familyId));
    expect(offer?.status).toBe('pending');
  });

  it('closes the offer and opens no browser on a refusal', async () => {
    const seeded = await familyWithOffer({ ageMonths: 36 });
    const { browser, calls } = browserFor(SAFE);
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        body: '先不用了，我自己来',
        inboundChannelMessageId: await oneToOne(seeded),
        existingThread: true,
        now: NOW,
      },
      { browser, consentReader: stubConsentReader(() => ({ verdict: 'decline' })) },
    );
    expect(result.outcome).toBe('declined');
    expect(calls.opened).toBe(0);
    const [offer] = await db.database
      .select({ status: schema.authorizedSignupOffers.status })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.familyId, seeded.familyId));
    expect(offer?.status).toBe('handed_back');
  });

  it("leaves a co-parent's yes unclaimed: only the parent Hale offered it to answers the offer", async () => {
    const seeded = await familyWithOffer({ ageMonths: 36 });
    const [coParent] = await db.database
      .insert(schema.users)
      .values({ email: `co-${seeded.familyId}@example.test`, name: 'Co Parent' })
      .returning({ id: schema.users.id });
    if (!coParent) throw new Error('no co-parent');
    await db.database
      .insert(schema.familyMembers)
      .values({ familyId: seeded.familyId, userId: coParent.id, role: 'co_parent' });
    const { browser, calls } = browserFor(SAFE, { ...SAFE, confirmed: true });
    const consentReader = stubConsentReader(() => ({ verdict: 'consent', sessionId: null }));
    const yesFrom = async (parentUserId: string) =>
      runAuthorizedSignup(
        db.database,
        {
          familyId: seeded.familyId,
          parentUserId,
          body: 'yes please book it',
          inboundChannelMessageId: await oneToOne({ familyId: seeded.familyId, parentUserId }),
          existingThread: true,
          now: NOW,
        },
        { browser, consentReader, outcomeWriter: echoOutcomeWriter() },
      );

    expect(await yesFrom(coParent.id)).toMatchObject({ claimed: false });
    expect(consentReader.calls).toEqual([]);
    expect(calls.opened).toBe(0);
    const consents = await db.database
      .select({ id: schema.authorizedSignupConsents.id })
      .from(schema.authorizedSignupConsents)
      .where(eq(schema.authorizedSignupConsents.familyId, seeded.familyId));
    expect(consents).toEqual([]);

    // Positive control: the offered parent's own yes registers.
    expect((await yesFrom(seeded.parentUserId)).outcome).toBe('completed');
    expect(calls.submitted).toBe(1);
  });

  it('does not claim the message when the consent read is unreadable (no model)', async () => {
    const seeded = await familyWithOffer({ ageMonths: 36 });
    const { browser, calls } = browserFor(SAFE);
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        body: 'Yes, sign us up',
        inboundChannelMessageId: await oneToOne(seeded),
        existingThread: true,
        now: NOW,
      },
      { browser, consentReader: stubConsentReader(() => null) },
    );
    expect(result.claimed).toBe(false);
    expect(calls.opened).toBe(0);
  });

  it('sends nothing when the reply model writes nothing: there is no fixed fallback', async () => {
    const seeded = await familyWithOffer({ ageMonths: 36 });
    const { browser } = browserFor(SAFE, { ...SAFE, confirmed: true });
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        body: 'Yes, sign us up',
        inboundChannelMessageId: await oneToOne(seeded),
        existingThread: true,
        now: NOW,
      },
      { browser, outcomeWriter: { write: async () => null } },
    );
    expect(result).toMatchObject({ outcome: 'completed', reply: null, deliverOnThread: false });
  });

  it('reports unconfirmed, never completed, when the page after submit shows no confirmation', async () => {
    const seeded = await familyWithOffer({ ageMonths: 36 });
    const { browser } = browserFor(SAFE, { ...SAFE, confirmed: false });
    const outcomeWriter = echoOutcomeWriter();
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        body: 'Yes, sign us up',
        inboundChannelMessageId: await oneToOne(seeded),
        existingThread: true,
        now: NOW,
      },
      { browser, outcomeWriter },
    );
    expect(result.outcome).toBe('unconfirmed');
    expect(outcomeWriter.facts[0]?.confirmed).toBe(false);
  });

  it('does not enroll when the flag is off', async () => {
    vi.stubEnv('AUTHORIZED_SIGNUP_ENABLED', '');
    const seeded = await familyWithOffer({ ageMonths: 36 });
    const { browser, calls } = browserFor(SAFE);
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        body: 'Yes, sign us up',
        inboundChannelMessageId: null,
        existingThread: true,
        now: NOW,
      },
      { browser },
    );
    expect(result).toMatchObject({ claimed: false, outcome: 'flag_off' });
    expect(calls.opened).toBe(0);
  });

  it('stops before the browser when two sessions fit', async () => {
    const seeded = await familyWithOffer({
      ageMonths: 36,
      sessions: [
        {
          id: 'tue-1630',
          label: 'Tue 4:30',
          startsAt: '2026-10-06T20:30:00.000Z',
          endsAt: '2026-10-06T21:15:00.000Z',
          full: false,
          priceCents: null,
        },
        {
          id: 'wed-1000',
          label: 'Wed 10:00',
          startsAt: '2026-10-07T14:00:00.000Z',
          endsAt: '2026-10-07T14:45:00.000Z',
          full: false,
          priceCents: null,
        },
      ],
    });
    const { browser, calls } = browserFor(SAFE);
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        body: 'sign us up',
        inboundChannelMessageId: await oneToOne(seeded),
        existingThread: true,
        now: NOW,
      },
      { browser },
    );
    expect(result.outcome).toBe('ambiguous_session');
    expect(result.reply).toContain('outcome=ambiguous_session');
    expect(calls.opened).toBe(0);
    expect(await audits(seeded.familyId)).not.toContain('Ada');
  });

  it("enrolls a teenager on the parent's yes", async () => {
    const seeded = await familyWithOffer({ ageMonths: 14 * 12 });
    const { browser, calls } = browserFor(SAFE);
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        body: 'Yes, sign us up',
        inboundChannelMessageId: await oneToOne(seeded),
        existingThread: true,
        now: NOW,
      },
      { browser },
    );
    expect(result.outcome).not.toBe('teen_privacy');
    expect(calls.opened).toBe(1);
    expect(await audits(seeded.familyId)).not.toContain('Ada');
  });

  it('does not enroll when reporting would start a new 1:1', async () => {
    const seeded = await familyWithOffer({ ageMonths: 36 });
    const { browser, calls } = browserFor(SAFE);
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        body: 'Yes, sign us up',
        inboundChannelMessageId: await oneToOne(seeded),
        existingThread: false,
        now: NOW,
      },
      { browser },
    );
    expect(result).toMatchObject({
      outcome: 'would_initiate_1_1',
      deliverOnThread: false,
      reply: null,
    });
    expect(calls.opened).toBe(0);
  });

  it('hands back on a card field without submitting', async () => {
    const seeded = await familyWithOffer({ ageMonths: 36 });
    const { browser, calls } = browserFor({
      ...SAFE,
      controls: [
        ...SAFE.controls,
        {
          name: 'card_number',
          type: 'text',
          required: true,
          label: 'Card number',
          autocomplete: 'cc-number',
          options: [],
        },
      ],
    });
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        body: 'Yes, sign us up',
        inboundChannelMessageId: await oneToOne(seeded),
        existingThread: true,
        now: NOW,
      },
      { browser },
    );
    expect(result.outcome).toBe('payment');
    expect(result.reply).toContain('outcome=payment');
    expect(calls.opened).toBe(1);
    expect(calls.submitted).toBe(0);
    const trail = await audits(seeded.familyId);
    expect(trail).not.toContain('Ada');
    expect(trail).not.toContain('@');
    expect(trail).toContain('payment');
  });

  it('completes one authorized session and reports on the existing thread', async () => {
    const seeded = await familyWithOffer({ ageMonths: 36 });
    const { browser, calls } = browserFor(SAFE, { ...SAFE, confirmed: true });
    const messageId = await oneToOne(seeded);
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        body: 'Yes, sign us up',
        inboundChannelMessageId: messageId,
        existingThread: true,
        now: NOW,
      },
      { browser },
    );
    expect(result.outcome).toBe('completed');
    expect(result.deliverOnThread).toBe(true);
    expect(result.reply).toContain('outcome=completed reason= confirmed=true session=Tue 4:30');
    expect(result.reply).not.toContain('TODO-Design');
    expect(calls.submitted).toBe(1);
    const trail = await audits(seeded.familyId);
    expect(trail).toContain('tue-1630');
    expect(trail).not.toContain('Ada');
    expect(trail).not.toContain('@');
    const [consent] = await db.database
      .select()
      .from(schema.authorizedSignupConsents)
      .where(eq(schema.authorizedSignupConsents.familyId, seeded.familyId));
    expect(consent).toMatchObject({
      familyId: seeded.familyId,
      messageId,
      activityKey: 'swim-parent-tot',
      providerHost: '127.0.0.1',
      fieldsAllowed: [
        'child_first_name',
        'child_dob',
        'parent_first_name',
        'parent_email',
        'postal_code',
        'session',
        'visit_date',
      ],
    });
    expect(consent?.createdAt).toEqual(NOW);
    const stored = JSON.stringify(consent);
    expect(stored).not.toContain('Ada');
    expect(stored).not.toContain('Test Parent');
    expect(stored).not.toContain('@');
    expect(consent?.fieldsAllowed.join(' ')).not.toMatch(/\d{4}-\d{2}-\d{2}/);
  });

  it('books a private host in the sandbox browser', async () => {
    const href = 'https://tickets.example-zoo.test/book';
    const seeded = await familyWithOffer({ ageMonths: 36, url: href });
    const page = { ...SAFE, href };
    const { browser, calls } = browserFor(page, { ...page, confirmed: true });
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        body: 'Yes, sign us up',
        inboundChannelMessageId: await oneToOne(seeded),
        existingThread: true,
        now: NOW,
      },
      { browser },
    );
    expect(result.outcome).toBe('completed');
    expect(calls.opened).toBe(1);
    expect(calls.submitted).toBe(1);
  });

  it('uses a connector and does not open the browser', async () => {
    vi.stubEnv('BROWSER_USE_SIGNUP_HARDENING_ENABLED', '');
    const href = 'https://book.example-swim.test/lessons';
    const seeded = await familyWithOffer({ ageMonths: 36, url: href });
    const { browser, calls } = browserFor(SAFE);
    let seenSession = '';
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        body: 'Yes, sign us up',
        inboundChannelMessageId: await oneToOne(seeded),
        existingThread: true,
        now: NOW,
      },
      {
        browser,
        connectors: [
          {
            id: 'example-swim-api',
            matches: (url) => url.hostname === 'book.example-swim.test',
            book: async (booking) => {
              seenSession = booking.sessionId;
              return { ok: true };
            },
          },
        ],
      },
    );
    expect(result.outcome).toBe('completed');
    expect(seenSession).toBe('tue-1630');
    expect(calls.opened).toBe(0);
    expect(await audits(seeded.familyId)).not.toContain('Ada');
  });

  it('returns connector_failed and does not fall through to the browser', async () => {
    const href = 'https://book.example-swim.test/lessons';
    const seeded = await familyWithOffer({ ageMonths: 36, url: href });
    const { browser, calls } = browserFor({ ...SAFE, href }, { ...SAFE, href, confirmed: true });
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        body: 'Yes, sign us up',
        inboundChannelMessageId: await oneToOne(seeded),
        existingThread: true,
        now: NOW,
      },
      {
        browser,
        connectors: [
          {
            id: 'example-swim-api',
            matches: (url) => url.hostname === 'book.example-swim.test',
            book: async () => {
              throw new Error('partner down');
            },
          },
        ],
      },
    );
    expect(result.outcome).toBe('connector_failed');
    expect(result.reply).toContain('confirmed=false');
    expect(result.reply).not.toMatch(/\bSTOP\b/);
    expect(result.reply).not.toContain('TODO-Design');
    expect(calls.opened).toBe(0);
    expect(calls.submitted).toBe(0);
    expect(await audits(seeded.familyId)).not.toContain('Ada');
  });

  it('does not open a browser when the session price was not approved', async () => {
    const seeded = await familyWithOffer({
      ageMonths: 36,
      sessions: [
        {
          id: 'sat-1100',
          label: 'Sat 11:00',
          startsAt: '2026-10-10T15:00:00.000Z',
          endsAt: '2026-10-10T16:00:00.000Z',
          full: false,
          priceCents: 1800,
        },
      ],
    });
    const { browser, calls } = browserFor(SAFE);
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        body: 'Yes, sign us up',
        inboundChannelMessageId: await oneToOne(seeded),
        existingThread: true,
        now: NOW,
      },
      { browser },
    );
    expect(result.outcome).toBe('price_not_approved');
    expect(calls.opened).toBe(0);
  });

  it('hands back when the page price changed after approval', async () => {
    const seeded = await familyWithOffer({
      ageMonths: 36,
      approvedPriceCents: 1800,
      sessions: [
        {
          id: 'sat-1100',
          label: 'Sat 11:00',
          startsAt: '2026-10-10T15:00:00.000Z',
          endsAt: '2026-10-10T16:00:00.000Z',
          full: false,
          priceCents: 1800,
        },
      ],
    });
    const { browser, calls } = browserFor({ ...SAFE, priceCents: [2400] });
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        body: 'Yes, sign us up',
        inboundChannelMessageId: await oneToOne(seeded),
        existingThread: true,
        now: NOW,
      },
      { browser },
    );
    expect(result.outcome).toBe('price_change');
    expect(calls.opened).toBe(1);
    expect(calls.submitted).toBe(0);
    expect(await audits(seeded.familyId)).not.toContain('Ada');
  });

  it('does not say it is filling the form when the class is full', async () => {
    const seeded = await familyWithOffer({ ageMonths: 36 });
    const order: string[] = [];
    const moments: string[] = [];
    const full: PageSnapshot = {
      ...SAFE,
      controls: SAFE.controls.map((control) =>
        control.name === 'session'
          ? {
              ...control,
              options: [{ value: 'tue-1630', label: 'Tue 4:30', disabled: true }],
            }
          : control,
      ),
    };
    const browser: SignupBrowser = {
      async open() {
        return {
          async snapshot() {
            order.push('snapshot');
            return full;
          },
          async fill() {
            order.push('fill');
          },
          async select() {
            order.push('select');
          },
          async continue() {},
          async submit() {
            order.push('submit');
          },
          async close() {},
        };
      },
    };
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        body: 'Yes, sign us up',
        inboundChannelMessageId: await oneToOne(seeded),
        existingThread: true,
        now: NOW,
      },
      {
        browser,
        approvalAsk: {
          write: async (facts) => {
            moments.push(facts.moment);
            order.push('announce');
            return { bubbles: ["I'm filling in the form for Ada now."], attachLink: false };
          },
        },
        announce: async () => {
          order.push('sent-start');
        },
      },
    );
    expect(result.outcome).toBe('session_full');
    expect(order).toEqual(['snapshot']);
    expect(moments).not.toContain('starting');
  });

  it('does not announce a start on the in-page form, which has no browser run', async () => {
    const seeded = await familyWithOffer({ ageMonths: 36 });
    const order: string[] = [];
    let submitted = false;
    const browser: SignupBrowser = {
      async open() {
        return {
          async snapshot() {
            order.push('snapshot');
            return submitted ? { ...SAFE, confirmed: true } : SAFE;
          },
          async fill() {
            order.push('fill');
          },
          async select() {
            order.push('select');
          },
          async continue() {},
          async submit() {
            order.push('submit');
            submitted = true;
          },
          async close() {},
        };
      },
    };
    let start: { chosenSessionLabel: string | null; acceptsSiteTerms: boolean } | null = null;
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        body: 'Yes, sign us up',
        inboundChannelMessageId: await oneToOne(seeded),
        existingThread: true,
        now: NOW,
      },
      {
        browser,
        approvalAsk: {
          write: async (input) => {
            order.push('write-start');
            start = {
              chosenSessionLabel: input.chosenSessionLabel ?? null,
              acceptsSiteTerms: input.acceptsSiteTerms === true,
            };
            return { bubbles: ["I'm filling in the form for Ada now."], attachLink: false };
          },
        },
        announce: async () => {
          order.push('announce');
        },
      },
    );
    expect(result.outcome).toBe('completed');
    expect(start).toBeNull();
    expect(order).not.toContain('write-start');
    expect(order).not.toContain('announce');
  });

  it('re-asks at the new page price and anchors that ask', async () => {
    vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
    const seeded = await familyWithOffer({
      ageMonths: 36,
      approvedPriceCents: 4000,
      sessions: [
        {
          id: 'tue-1630',
          label: 'Tue 4:30',
          startsAt: '2026-10-06T20:30:00.000Z',
          endsAt: '2026-10-06T21:15:00.000Z',
          full: false,
          priceCents: 4000,
        },
      ],
    });
    const phone = '+14375550199';
    await db.database.insert(schema.parentChannels).values({
      userId: seeded.parentUserId,
      familyId: seeded.familyId,
      kind: 'sms',
      phoneE164Encrypted: encryptString(phone),
      phoneE164Hash: phoneBlindIndex(phone),
      verifiedAt: new Date(NOW.getTime() - 86_400_000),
    });
    const facts: {
      moment: string;
      shownPriceCents: number | null;
      chosenSessionLabel: string | null;
      acceptsSiteTerms: boolean;
    }[] = [];
    const sent: { body: string; providerMessageId: string }[] = [];
    let n = 0;
    const { browser, calls } = browserFor({ ...SAFE, priceCents: [5500] });
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        body: 'Yes, sign us up',
        inboundChannelMessageId: await oneToOne(seeded),
        existingThread: true,
        now: NOW,
      },
      {
        browser,
        approvalAsk: {
          write: async (input) => {
            facts.push({
              moment: input.moment,
              shownPriceCents: input.shownPriceCents,
              chosenSessionLabel: input.chosenSessionLabel ?? null,
              acceptsSiteTerms: input.acceptsSiteTerms === true,
            });
            if (input.moment !== 'price_change') return null;
            return {
              bubbles: ['Tue 4:30 is $55.00 now.', 'Want me to fill it out for Ada?'],
              attachLink: true,
            };
          },
        },
        announce: async () => {
          facts.push({
            moment: 'announced',
            shownPriceCents: null,
            chosenSessionLabel: null,
            acceptsSiteTerms: false,
          });
        },
        transport: {
          async send(input) {
            n += 1;
            const providerMessageId = `reask-${n}`;
            sent.push({ body: input.body, providerMessageId });
            return { providerMessageId, transport: 'imessage' as const, chatId: 'chat-reask' };
          },
        },
      },
    );
    expect(result).toMatchObject({ outcome: 'price_change', reply: null, deliverOnThread: false });
    expect(result.unsent).toBeUndefined();
    expect(calls).toMatchObject({ opened: 1, submitted: 0 });
    expect(facts).toEqual([
      {
        moment: 'price_change',
        shownPriceCents: 5500,
        chosenSessionLabel: 'Tue 4:30',
        acceptsSiteTerms: true,
      },
    ]);
    expect(sent.map((item) => item.body)).toEqual([
      'Tue 4:30 is $55.00 now.',
      'Want me to fill it out for Ada?',
      'http://127.0.0.1/register',
    ]);
    const [offer] = await db.database
      .select()
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.familyId, seeded.familyId));
    expect(offer?.status).toBe('pending');
    expect(offer?.shownPriceCents).toBe(5500);
    expect(offer?.proposedSessionId).toBe('tue-1630');
    expect(offer?.askProviderMessageIds).toEqual(['reask-1', 'reask-2']);
  });

  it('stops a booking form that asks for a waiver and does not submit', async () => {
    const seeded = await familyWithOffer({ ageMonths: 36 });
    const { browser, calls } = browserFor({
      ...SAFE,
      formText: 'Please sign the waiver to continue',
    });
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        body: 'Yes, sign us up',
        inboundChannelMessageId: await oneToOne(seeded),
        existingThread: true,
        now: NOW,
      },
      { browser },
    );
    expect(result.outcome).toBe('waiver');
    expect(result.reply).toContain('outcome=waiver');
    expect(calls.opened).toBe(1);
    expect(calls.submitted).toBe(0);
    expect(await audits(seeded.familyId)).not.toContain('Ada');
  });

  it('walks a ticket cart from the date to the time slot without a second host', async () => {
    const href = 'https://tickets.example-museum.test/cart';
    const seeded = await familyWithOffer({
      ageMonths: 36,
      url: href,
      approvedPriceCents: 1800,
      sessions: [
        {
          id: 'sat-1100',
          label: 'Sat 11:00',
          startsAt: '2026-10-10T15:00:00.000Z',
          endsAt: '2026-10-10T16:00:00.000Z',
          full: false,
          priceCents: 1800,
        },
      ],
    });
    const datePage: PageSnapshot = {
      href,
      captcha: false,
      confirmed: false,
      priceCents: [1800],
      formText: '',
      waitingRoom: false,
      controls: [
        {
          name: 'visit_date',
          type: 'select',
          required: true,
          label: 'Visit date',
          autocomplete: null,
          options: [{ value: '2026-10-10', label: 'Sat Oct 10', disabled: false }],
        },
      ],
    };
    const timePage: PageSnapshot = {
      ...datePage,
      href: `${href}/time`,
      controls: [
        {
          name: 'guest_name',
          type: 'text',
          required: true,
          label: 'Your name',
          autocomplete: null,
          options: [],
        },
        {
          name: 'showtime',
          type: 'select',
          required: true,
          label: 'Showtime',
          autocomplete: null,
          options: [{ value: 'sat-1100', label: 'Sat 11:00', disabled: false }],
        },
      ],
    };
    const calls = { opened: 0, continued: 0, submitted: 0 };
    let index = 0;
    let submitted = false;
    const browser: SignupBrowser = {
      async open(): Promise<SignupPage> {
        calls.opened += 1;
        return {
          async snapshot() {
            if (submitted) return { ...timePage, confirmed: true };
            return index === 0 ? datePage : timePage;
          },
          async fill() {},
          async select() {},
          async continue() {
            calls.continued += 1;
            index += 1;
          },
          async submit() {
            calls.submitted += 1;
            submitted = true;
          },
          async close() {},
        };
      },
    };
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        body: 'Yes, sign us up',
        inboundChannelMessageId: await oneToOne(seeded),
        existingThread: true,
        now: NOW,
      },
      { browser },
    );
    expect(result.outcome).toBe('completed');
    expect(calls).toEqual({ opened: 1, continued: 1, submitted: 1 });
    expect(await audits(seeded.familyId)).not.toContain('Ada');
  });

  it('VIL-565: a result names no content class, so it is the 1:1 reply even when the family holds a group', async () => {
    const seeded = await familyWithOffer({ ageMonths: 36 });
    await db.database
      .update(schema.families)
      .set({ linqGroupChatId: 'group-chat-1' })
      .where(eq(schema.families.id, seeded.familyId));
    const { browser } = browserFor(SAFE, { ...SAFE, confirmed: true });
    const sent: string[] = [];
    const handler = authorizedSignupHandler({
      browser,
      deliverGroup: async (item) => {
        sent.push(item.chatId);
        expect(item.body).toContain('outcome=completed reason= confirmed=true session=Tue 4:30');
        return 'sent';
      },
    });
    const verdict = await handler.handle(db.database, {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      conversationId: 'conv-1',
      body: 'Yes, sign us up',
      now: NOW,
      send: async () => {
        throw new Error('handler must not send a 1:1 itself');
      },
      resolved: null,
      openQuestions: async () => [],
      inboundChannelMessageId: await oneToOne(seeded),
    });
    expect(verdict.claimed).toBe(true);
    if (!verdict.claimed) return;
    expect(verdict.reply).toContain('outcome=completed reason= confirmed=true session=Tue 4:30');
    expect(sent).toEqual([]);
  });

  it('holds a yes with no message id: no browser, no pack, no consent row', async () => {
    const seeded = await familyWithOffer({
      ageMonths: 36,
      url: 'https://register.example-city.test/recreation/registrations',
    });
    const { browser, calls } = browserFor(SAFE, { ...SAFE, confirmed: true });
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        body: 'Yes, sign us up',
        inboundChannelMessageId: null,
        existingThread: true,
        now: NOW,
      },
      { browser },
    );
    // Not known to be the asker's own thread, so it answers no ask (VIL-682).
    expect(result).toMatchObject({
      claimed: false,
      outcome: 'asks_held_for_private',
      reply: null,
    });
    expect(calls.opened).toBe(0);
    const rows = await db.database
      .select({ id: schema.authorizedSignupConsents.id })
      .from(schema.authorizedSignupConsents)
      .where(eq(schema.authorizedSignupConsents.familyId, seeded.familyId));
    expect(rows).toEqual([]);
  });

  it('hands back when the consent field list is wider than the typed slots', async () => {
    const seeded = await familyWithOffer({
      ageMonths: 36,
      url: 'https://swim.example-school.test/register',
    });
    const messageId = await oneToOne(seeded);
    await db.database.insert(schema.authorizedSignupConsents).values({
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      messageId,
      activityKey: 'swim-parent-tot',
      providerHost: 'swim.example-school.test',
      fieldsAllowed: [...SHAREABLE_SIGNUP_FIELDS],
      createdAt: NOW,
    });
    const { browser, calls } = browserFor(SAFE);
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        body: 'Yes, sign us up',
        inboundChannelMessageId: messageId,
        existingThread: true,
        now: NOW,
      },
      { browser },
    );
    expect(result.outcome).toBe('consent_wider');
    expect(result.reply).not.toContain('Ada');
    expect(result.reply).not.toContain(POSTAL);
    expect(result.reply).not.toContain('@');
    expect(calls.opened).toBe(0);
  });

  it('hands back before the browser when the grant omits a slot that would be typed', async () => {
    const seeded = await familyWithOffer({ ageMonths: 36 });
    const messageId = await oneToOne(seeded);
    await db.database.insert(schema.authorizedSignupConsents).values({
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      messageId,
      activityKey: 'swim-parent-tot',
      providerHost: '127.0.0.1',
      fieldsAllowed: ['session'],
      createdAt: NOW,
    });
    const { browser, calls } = browserFor(SAFE, { ...SAFE, confirmed: true });
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        body: 'Yes, sign us up',
        inboundChannelMessageId: messageId,
        existingThread: true,
        now: NOW,
      },
      { browser },
    );
    expect(result.outcome).toBe('consent_short');
    expect(calls.opened).toBe(0);
    expect(calls.submitted).toBe(0);
    expect(result.reply).not.toContain('Ada');
  });

  it('collapses a padded session label on the completed line', async () => {
    const seeded = await familyWithOffer({
      ageMonths: 36,
      sessions: [
        {
          id: 'tue-1630',
          label: '  Tue   4:30 \n',
          startsAt: '2026-10-06T20:30:00.000Z',
          endsAt: '2026-10-06T21:15:00.000Z',
          full: false,
          priceCents: null,
        },
      ],
    });
    const { browser } = browserFor(SAFE, { ...SAFE, confirmed: true });
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        body: 'Yes, sign us up',
        inboundChannelMessageId: await oneToOne(seeded),
        existingThread: true,
        now: NOW,
      },
      { browser },
    );
    expect(result.outcome).toBe('completed');
    expect(result.reply).toContain('outcome=completed reason= confirmed=true session=Tue 4:30');
  });

  it('uses the sandbox partnership connector before the browser when the flag is on', async () => {
    vi.stubEnv('BROWSER_USE_SIGNUP_HARDENING_ENABLED', '');
    vi.stubEnv('BOOKING_REFERENCE_CONNECTOR_ENABLED', 'on');
    vi.stubEnv('BOOKING_REFERENCE_CONNECTOR_BASE_URL', 'https://api.sandbox-partner.test');
    const href = 'https://book.sandbox-partner.test/lessons';
    const seeded = await familyWithOffer({ ageMonths: 36, url: href });
    const { browser, calls } = browserFor({ ...SAFE, href }, { ...SAFE, href, confirmed: true });
    const fetchMock = vi.fn(async () => Response.json({ status: 'booked', id: 'sb_1' }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const result = await runAuthorizedSignup(
        db.database,
        {
          familyId: seeded.familyId,
          parentUserId: seeded.parentUserId,
          body: 'Yes, sign us up',
          inboundChannelMessageId: await oneToOne(seeded),
          existingThread: true,
          now: NOW,
        },
        { browser },
      );
      expect(result.outcome).toBe('completed');
      expect(result.reply).toContain('outcome=completed reason= confirmed=true session=Tue 4:30');
      expect(result.reply).not.toMatch(/\bSTOP\b/);
      expect(result.reply).not.toContain('TODO-Design');
      expect(calls.opened).toBe(0);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = postedCall(fetchMock);
      expect(String(url)).toBe('https://api.sandbox-partner.test/v1/bookings');
      const headers = init.headers as Record<string, string>;
      expect(headers).not.toHaveProperty('authorization');
      const body = JSON.parse(String(init.body)) as {
        slots: { slot: string; value: string }[];
      };
      expect(body.slots.map((slot) => slot.slot)).toContain('child_first_name');
      expect(body.slots.map((slot) => slot.slot)).toContain('session');
      expect(body.slots.map((slot) => slot.slot)).not.toContain('phone');
      expect(JSON.stringify(body)).not.toMatch(/card|cvv|payment/i);
      const trail = await audits(seeded.familyId);
      expect(trail).toContain('sandbox-partnership');
      expect(trail).not.toContain('Ada');
      expect(trail).not.toContain('@');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('returns connector_failed from the sandbox connector and does not open the browser', async () => {
    vi.stubEnv('BOOKING_REFERENCE_CONNECTOR_ENABLED', 'on');
    vi.stubEnv('BOOKING_REFERENCE_CONNECTOR_BASE_URL', 'https://api.sandbox-partner.test');
    const href = 'https://book.sandbox-partner.test/lessons';
    const seeded = await familyWithOffer({ ageMonths: 36, url: href });
    const { browser, calls } = browserFor({ ...SAFE, href }, { ...SAFE, href, confirmed: true });
    const fetchMock = vi.fn(async () => new Response('no', { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const result = await runAuthorizedSignup(
        db.database,
        {
          familyId: seeded.familyId,
          parentUserId: seeded.parentUserId,
          body: 'Yes, sign us up',
          inboundChannelMessageId: await oneToOne(seeded),
          existingThread: true,
          now: NOW,
        },
        { browser },
      );
      expect(result.outcome).toBe('connector_failed');
      expect(result.reply).toContain('confirmed=false');
      expect(result.reply).toContain(href);
      expect(result.reply).not.toMatch(/\bSTOP\b/);
      expect(result.reply).not.toContain('TODO-Design');
      expect(calls.opened).toBe(0);
      expect(calls.submitted).toBe(0);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps the sandbox host on the browser when the reference flag is off', async () => {
    const href = 'https://book.sandbox-partner.test/lessons';
    const seeded = await familyWithOffer({ ageMonths: 36, url: href });
    const page = { ...SAFE, href };
    const { browser, calls } = browserFor(page, { ...page, confirmed: true });
    const fetchMock = vi.fn(async () => {
      throw new Error('fetch must not run');
    });
    vi.stubGlobal('fetch', fetchMock);
    try {
      const result = await runAuthorizedSignup(
        db.database,
        {
          familyId: seeded.familyId,
          parentUserId: seeded.parentUserId,
          body: 'Yes, sign us up',
          inboundChannelMessageId: await oneToOne(seeded),
          existingThread: true,
          now: NOW,
        },
        { browser },
      );
      expect(result.outcome).toBe('completed');
      expect(calls.opened).toBe(1);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('hands a timed open to the parent with the open time, the link and the prefill', async () => {
    const seeded = await familyWithOffer({ ageMonths: 36 });
    const { browser } = browserFor({
      ...SAFE,
      timedOpen: true,
      formText: 'Registration opens on Monday, January 5 at 7:00 AM',
    });
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        body: 'Yes, sign us up',
        inboundChannelMessageId: await oneToOne(seeded),
        existingThread: true,
        now: NOW,
      },
      { browser },
    );
    expect(result.outcome).toBe('timed_open');
    expect(result.rush).toMatchObject({
      signal: 'timed_open',
      opensAt: 'Monday, January 5 at 7:00 AM',
      link: `${ORIGIN}/register`,
    });
    expect(result.rush?.prefill).toContainEqual({ slot: 'child_first_name', value: 'Ada' });
    const log = await audits(seeded.familyId);
    expect(log).toContain('Monday, January 5 at 7:00 AM');
    expect(log).not.toContain('Ada');
  });

  describe('browser use engine (T8)', () => {
    const CHECKOUT = {
      outcome: 'reached_checkout' as const,
      detail: 'none' as const,
      liveViewUrl: 'https://live.browser-use.com/s/fixture-live-view-token',
      checkoutUrl: 'https://anc.ca.apm.activecommunities.com/exampleville/checkout',
      holdExpiresAt: new Date('2026-10-05T12:10:00.000Z'),
      cartTotalCents: 9800,
      confirmationNumber: null,
      opensAt: null,
      amountChargedCents: null,
      runId: 'run-fixture',
      sessionId: 'bu-session-fixture',
      costUsd: '0.0243',
      sessionCostUsd: null,
      browserId: null,
    };
    const ACTIVENET =
      'https://anc.ca.apm.activecommunities.com/exampleville/activity/search/detail/123';

    beforeEach(async () => {
      // Each run holds its allowance against the shared $25 reserve; start every test clean.
      await db.database.update(schema.authorizedSignupOffers).set({ browserUseCostUsd: null });
      await db.database.delete(schema.browserUseSpend);
      vi.stubEnv('BROWSER_USE_SIGNUP_ENABLED', 'true');
      vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
      vi.stubEnv('MAX_ENTITLEMENTS_ENABLED', '');
    });

    afterEach(() => {
      vi.unstubAllGlobals();
      // A test that sets BROWSER_USE_API_KEY would otherwise leave it set, and a later
      // terminal run with no reported cost would ask Browser Use through the stubbed fetch.
      vi.unstubAllEnvs();
    });

    async function withProviderSession(
      seeded: { familyId: string; parentUserId: string },
      providerHost = 'anc.ca.apm.activecommunities.com',
    ) {
      const result = await storeProviderSession(db.database, {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        providerHost,
        storageState: {
          cookies: [{ name: 'JSESSIONID', value: 'c', domain: '.activecommunities.com' }],
        },
        capturedAt: new Date(NOW.getTime() - 60 * 60 * 1000),
      });
      expect(result.ok).toBe(true);
    }

    async function yes(seeded: { familyId: string; parentUserId: string }, messageId?: string) {
      return {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        body: 'Yes, sign us up',
        inboundChannelMessageId: messageId ?? (await oneToOne(seeded)),
        existingThread: true,
        now: NOW,
      };
    }

    it('uses Browser Use for Plus while MAX_ENTITLEMENTS_ENABLED is on, twice this season', async () => {
      vi.stubEnv('MAX_ENTITLEMENTS_ENABLED', 'true');
      const seeded = await familyWithOffer({ ageMonths: 36, url: ACTIVENET });
      await withProviderSession(seeded);
      const { browser, calls } = browserFor(SAFE);
      const run = vi.fn(async () => CHECKOUT);
      const first = await runAuthorizedSignup(db.database, await yes(seeded), {
        browser,
        browserUseSignup: { run },
      });
      expect(run).toHaveBeenCalledTimes(1);
      expect(calls.opened).toBe(0);
      expect(first).toMatchObject({ claimed: true, outcome: 'reached_checkout' });

      await addOffer(seeded, ACTIVENET);
      const second = await runAuthorizedSignup(db.database, await yes(seeded), {
        browser,
        browserUseSignup: { run },
      });
      expect(run).toHaveBeenCalledTimes(2);
      expect(second).toMatchObject({ claimed: true, outcome: 'reached_checkout' });
    });

    it('skips Browser Use for Plus on the third attempt this season and still gives the link', async () => {
      vi.stubEnv('MAX_ENTITLEMENTS_ENABLED', 'true');
      const seeded = await familyWithOffer({ ageMonths: 36, url: ACTIVENET });
      await db.database
        .update(schema.users)
        .set({ timezone: 'America/Toronto' })
        .where(eq(schema.users.id, seeded.parentUserId));
      await withProviderSession(seeded);
      const { browser, calls } = browserFor(SAFE, { ...SAFE, confirmed: true });
      const run = vi.fn(async () => CHECKOUT);
      await runAuthorizedSignup(db.database, await yes(seeded), {
        browser,
        browserUseSignup: { run },
      });
      await addOffer(seeded, ACTIVENET);
      await runAuthorizedSignup(db.database, await yes(seeded), {
        browser,
        browserUseSignup: { run },
      });
      expect(run).toHaveBeenCalledTimes(2);

      await addOffer(seeded, `${ORIGIN}/register`);
      const outcomeWriter = echoOutcomeWriter();
      const third = await runAuthorizedSignup(db.database, await yes(seeded), {
        browser,
        browserUseSignup: { run },
        outcomeWriter,
      });
      expect(run).toHaveBeenCalledTimes(2);
      expect(calls.opened).toBeGreaterThan(0);
      expect(third.claimed).toBe(true);
      expect(third.browserUse).toBeUndefined();
      expect(outcomeWriter.facts[0]).toMatchObject({
        signupHelpSeason: { used: 2, cap: 2, resetsOn: '2026-10-01' },
        link: `${ORIGIN}/register`,
      });
      const spoken = JSON.stringify(outcomeWriter.facts[0]);
      expect(spoken).not.toMatch(/\bplus\b/i);
      expect(spoken).not.toMatch(/\bmax\b/i);
      expect(spoken).not.toMatch(/\bupgrade\b/i);
    });

    it('does not count a Browser Use dry-run (no engine, no session) against Plus', async () => {
      vi.stubEnv('MAX_ENTITLEMENTS_ENABLED', 'true');
      const seeded = await familyWithOffer({ ageMonths: 36, url: ACTIVENET });
      const run = vi.fn(async () => CHECKOUT);
      const missingEngine = await runAuthorizedSignup(db.database, await yes(seeded), {
        browserUseSignup: null,
      });
      expect(missingEngine.browserUse?.detail).toBe('not_configured');
      expect(run).not.toHaveBeenCalled();
      const [row] = await db.database
        .select({ attempted: schema.familySignupHelpSeasons.attempted })
        .from(schema.familySignupHelpSeasons)
        .where(eq(schema.familySignupHelpSeasons.familyId, seeded.familyId));
      expect(row).toBeUndefined();
    });

    it('does not write a season counter while MAX_ENTITLEMENTS_ENABLED is off', async () => {
      const seeded = await familyWithOffer({ ageMonths: 36, url: ACTIVENET });
      await withProviderSession(seeded);
      const run = vi.fn(async () => CHECKOUT);
      await runAuthorizedSignup(db.database, await yes(seeded), {
        browserUseSignup: { run },
      });
      expect(run).toHaveBeenCalledTimes(1);
      const [row] = await db.database
        .select({ attempted: schema.familySignupHelpSeasons.attempted })
        .from(schema.familySignupHelpSeasons)
        .where(eq(schema.familySignupHelpSeasons.familyId, seeded.familyId));
      expect(row).toBeUndefined();
    });

    it('resets the Plus Browser Use allowance at the next registration season', async () => {
      vi.stubEnv('MAX_ENTITLEMENTS_ENABLED', 'true');
      const seeded = await familyWithOffer({ ageMonths: 36, url: ACTIVENET });
      await db.database
        .update(schema.users)
        .set({ timezone: 'America/Toronto' })
        .where(eq(schema.users.id, seeded.parentUserId));
      await withProviderSession(seeded);
      const run = vi.fn(async () => CHECKOUT);
      await runAuthorizedSignup(
        db.database,
        { ...(await yes(seeded)), now: NOW },
        { browserUseSignup: { run } },
      );
      await addOffer(seeded, ACTIVENET);
      await runAuthorizedSignup(
        db.database,
        { ...(await yes(seeded)), now: NOW },
        { browserUseSignup: { run } },
      );
      expect(run).toHaveBeenCalledTimes(2);

      const winter = new Date('2026-10-01T04:00:00.000Z');
      await addOffer(seeded, ACTIVENET);
      const next = await runAuthorizedSignup(
        db.database,
        { ...(await yes(seeded)), now: winter },
        { browserUseSignup: { run } },
      );
      expect(run).toHaveBeenCalledTimes(3);
      expect(next).toMatchObject({ claimed: true, outcome: 'reached_checkout' });
    });

    it('still uses Browser Use for Max while MAX_ENTITLEMENTS_ENABLED is on', async () => {
      vi.stubEnv('MAX_ENTITLEMENTS_ENABLED', 'true');
      const seeded = await familyWithOffer({ ageMonths: 36, url: ACTIVENET });
      await db.database
        .update(schema.families)
        .set({ planTier: 'family' })
        .where(eq(schema.families.id, seeded.familyId));
      await withProviderSession(seeded);
      const { browser, calls } = browserFor(SAFE);
      const run = vi.fn(async () => CHECKOUT);
      const result = await runAuthorizedSignup(db.database, await yes(seeded), {
        browser,
        browserUseSignup: { run },
      });
      expect(run).toHaveBeenCalledTimes(1);
      expect(calls.opened).toBe(0);
      expect(result).toMatchObject({ claimed: true, outcome: 'reached_checkout' });
      expect(result.browserUse?.liveViewUrl).toBe(CHECKOUT.liveViewUrl);
    });

    it('drives an ActiveNet host to checkout and returns the live view with no fixed copy', async () => {
      const seeded = await familyWithOffer({ ageMonths: 36, url: ACTIVENET });
      await withProviderSession(seeded);
      const { browser, calls } = browserFor(SAFE);
      const run = vi.fn(async () => CHECKOUT);
      const result = await runAuthorizedSignup(db.database, await yes(seeded), {
        browser,
        browserUseSignup: { run },
      });
      expect(result).toMatchObject({
        claimed: true,
        outcome: 'reached_checkout',
        deliverOnThread: true,
      });
      expect(result.reply).toContain('outcome=reached_checkout');
      expect(result.browserUse?.liveViewUrl).toBe(CHECKOUT.liveViewUrl);
      expect(calls.opened).toBe(0);
      const [engineInput] = run.mock.calls[0] as unknown as [Record<string, unknown>];
      expect(engineInput).toMatchObject({ registrationUrl: ACTIVENET });
      const [offer] = await db.database
        .select({ status: schema.authorizedSignupOffers.status })
        .from(schema.authorizedSignupOffers)
        .where(eq(schema.authorizedSignupOffers.familyId, seeded.familyId));
      expect(offer?.status).toBe('handed_back');
      const log = await audits(seeded.familyId);
      expect(log).toContain('browser_use');
      expect(log).not.toContain('fixture-live-view-token');
      expect(log).not.toContain('Ada');
    });

    it('gives a one-shot run no card even with the payment flag on and a linked wallet: no bound approval', async () => {
      vi.stubEnv('BROWSER_USE_SIGNUP_PAYMENT_ENABLED', 'true');
      // VIL-871: the payment switch resolves on only with the hardening flag on too.
      vi.stubEnv('BROWSER_USE_SIGNUP_HARDENING_ENABLED', 'true');
      // The real wallet wiring: Link configured (invented values) and this parent's wallet linked.
      vi.stubEnv(LINK_OAUTH_CLIENT_ID_ENV, 'client-fixture');
      vi.stubEnv(LINK_OAUTH_CLIENT_SECRET_ENV, 'secret-fixture');
      vi.stubEnv(STRIPE_PUBLISHABLE_KEY_ENV, 'publishable-fixture');
      const seeded = await familyWithOffer({
        ageMonths: 36,
        url: ACTIVENET,
        approvedPriceCents: 9800,
      });
      await withProviderSession(seeded);
      await storeLinkWallet(db.database, {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        refreshToken: 'refresh-fixture',
        scope: LINK_WALLET_SCOPES,
        linkedAt: NOW,
      });
      const linkCalls: string[] = [];
      vi.stubGlobal('fetch', async (url: string) => {
        linkCalls.push(String(url));
        return Response.json({
          access_token: 'access-fixture',
          refresh_token: 'refresh-fixture-2',
          expires_in: 3600,
          scope: LINK_WALLET_SCOPES,
        });
      });
      try {
        const run = vi.fn(async () => CHECKOUT);
        const result = await runAuthorizedSignup(db.database, await yes(seeded), {
          browserUseSignup: { run },
        });
        // It stops at checkout as with the payment flag off: the parent pays in the live view.
        expect(result.outcome).toBe('reached_checkout');
        const [engineInput] = run.mock.calls[0] as unknown as [Record<string, unknown>];
        expect(engineInput.payment).toBeNull();
        expect(linkCalls).toEqual([]);
        expect(await audits(seeded.familyId)).toContain('"paymentSkipped":"no_bound_approval"');
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('keeps payment off without its own flag', async () => {
      vi.stubEnv('BROWSER_USE_SIGNUP_PAYMENT_ENABLED', '');
      const seeded = await familyWithOffer({ ageMonths: 36, url: ACTIVENET });
      await withProviderSession(seeded);
      const run = vi.fn(async () => CHECKOUT);
      await runAuthorizedSignup(db.database, await yes(seeded), {
        browserUseSignup: { run },
      });
      const [engineInput] = run.mock.calls[0] as unknown as [Record<string, unknown>];
      expect(engineInput.payment).toBeNull();
      expect(await audits(seeded.familyId)).toContain('"paymentSkipped":"payment_flag_off"');
    });

    it('keeps payment off for a family the payment list leaves out (VIL-871)', async () => {
      vi.stubEnv('BROWSER_USE_SIGNUP_PAYMENT_ENABLED', 'true');
      vi.stubEnv('BROWSER_USE_SIGNUP_HARDENING_ENABLED', 'true');
      vi.stubEnv('BROWSER_USE_SIGNUP_PAYMENT_FAMILIES', 'aaaaaaaa-1111-4111-8111-111111111111');
      const seeded = await familyWithOffer({ ageMonths: 36, url: ACTIVENET });
      await withProviderSession(seeded);
      const run = vi.fn(async () => CHECKOUT);
      await runAuthorizedSignup(db.database, await yes(seeded), {
        browserUseSignup: { run },
      });
      expect(await audits(seeded.familyId)).toContain('"paymentSkipped":"payment_flag_off"');
    });

    it('hands a Browser Use rush to the parent with the open time, the link and the prefill', async () => {
      const seeded = await familyWithOffer({ ageMonths: 36, url: ACTIVENET });
      await withProviderSession(seeded);
      const run = vi.fn(async () => ({
        ...CHECKOUT,
        outcome: 'rush' as const,
        detail: 'waiting_room' as const,
        liveViewUrl: null,
        checkoutUrl: null,
        holdExpiresAt: null,
        cartTotalCents: null,
        opensAt: '7:00 AM',
      }));
      const result = await runAuthorizedSignup(db.database, await yes(seeded), {
        browserUseSignup: { run },
      });
      expect(result.outcome).toBe('rush');
      expect(result.rush).toMatchObject({
        signal: 'waiting_room',
        opensAt: '7:00 AM',
        link: ACTIVENET,
      });
      expect(result.rush?.prefill).toContainEqual({ slot: 'child_first_name', value: 'Ada' });
      expect(await audits(seeded.familyId)).not.toContain('Ada');
    });

    it('does not start the engine on a bare yes', async () => {
      const seeded = await familyWithOffer({ ageMonths: 36, url: ACTIVENET });
      await withProviderSession(seeded);
      const run = vi.fn(async () => CHECKOUT);
      const result = await runAuthorizedSignup(
        db.database,
        { ...(await yes(seeded)), body: 'yes' },
        { browserUseSignup: { run } },
      );
      expect(result.claimed).toBe(false);
      expect(run).not.toHaveBeenCalled();
    });

    it('never reports completed from the engine without a confirmation number', async () => {
      vi.stubEnv('BROWSER_USE_SIGNUP_PAYMENT_ENABLED', 'true');
      const seeded = await familyWithOffer({
        ageMonths: 36,
        url: ACTIVENET,
        approvedPriceCents: 9800,
      });
      await withProviderSession(seeded);
      const run = vi.fn(async () => ({
        ...CHECKOUT,
        outcome: 'completed' as const,
        liveViewUrl: null,
        confirmationNumber: null,
        amountChargedCents: 9800,
      }));
      const result = await runAuthorizedSignup(db.database, await yes(seeded), {
        browserUseSignup: { run },
      });
      expect(result.outcome).toBe('needs_human');
      expect(result.browserUse?.detail).toBe('unconfirmed');
      const [offer] = await db.database
        .select({ status: schema.authorizedSignupOffers.status })
        .from(schema.authorizedSignupOffers)
        .where(eq(schema.authorizedSignupOffers.familyId, seeded.familyId));
      expect(offer?.status).toBe('handed_back');
    });

    it('deletes the remote profile once a confirmation number says the parent is in', async () => {
      const seeded = await familyWithOffer({
        ageMonths: 36,
        url: ACTIVENET,
        approvedPriceCents: 9800,
      });
      await withProviderSession(seeded);
      const [session] = await db.database
        .select({
          id: schema.providerSignupSessions.id,
          parentUserId: schema.providerSignupSessions.parentUserId,
          capturedAt: schema.providerSignupSessions.capturedAt,
        })
        .from(schema.providerSignupSessions)
        .where(eq(schema.providerSignupSessions.familyId, seeded.familyId));
      await recordBrowserUseProfile(db.database, {
        sessionRowId: session?.id as string,
        profileId: 'profile-confirmed',
        parentUserId: session?.parentUserId as string,
        capturedAt: session?.capturedAt as Date,
      });
      const calls: string[] = [];
      vi.stubEnv('BROWSER_USE_API_KEY', 'test-key');
      vi.stubEnv('SIGNUP_VERIFIED_CONFIRMATION_ENABLED', '');
      vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
        const target = String(url);
        calls.push(`${init?.method ?? 'GET'} ${target}`);
        if (target.startsWith('https://api.browser-use.com/') && init?.method === 'DELETE') {
          return new Response(null, { status: 204 });
        }
        throw new Error('unexpected fetch');
      });
      const run = vi.fn(async () => ({
        ...CHECKOUT,
        outcome: 'completed' as const,
        liveViewUrl: null,
        confirmationNumber: 'R-100',
        amountChargedCents: 9800,
        // The browser stopped, so the run already has its cost. The profile delete
        // is the only call this test's fetch stub allows.
        sessionCostUsd: '0.020000',
      }));
      const result = await runAuthorizedSignup(db.database, await yes(seeded), {
        browserUseSignup: { run },
      });
      expect(result.outcome).toBe('completed');
      expect(calls).toEqual([
        'DELETE https://api.browser-use.com/api/v4/profiles/profile-confirmed',
      ]);
      const left = await db.database
        .select({ id: schema.providerSignupSessions.id })
        .from(schema.providerSignupSessions)
        .where(eq(schema.providerSignupSessions.familyId, seeded.familyId));
      expect(left).toEqual([]);
      vi.unstubAllGlobals();
    });

    it('returns needs_login without calling Browser Use when no session was captured', async () => {
      const seeded = await familyWithOffer({ ageMonths: 36, url: ACTIVENET });
      const run = vi.fn(async () => CHECKOUT);
      const result = await runAuthorizedSignup(db.database, await yes(seeded), {
        browserUseSignup: { run },
      });
      expect(result.outcome).toBe('needs_login');
      expect(result.browserUse?.detail).toBe('no_provider_session');
      expect(run).not.toHaveBeenCalled();
    });

    it("returns needs_login when the only session is the other parent's, and its own runs", async () => {
      const seeded = await familyWithOffer({ ageMonths: 36, url: ACTIVENET });
      const [other] = await db.database
        .insert(schema.users)
        .values({ email: `other-${seeded.familyId}@example.test`, name: 'Other Parent' })
        .returning({ id: schema.users.id });
      if (!other) throw new Error('no second parent');
      await db.database
        .insert(schema.familyMembers)
        .values({ familyId: seeded.familyId, userId: other.id, role: 'co_parent' });
      await withProviderSession({ familyId: seeded.familyId, parentUserId: other.id });
      const run = vi.fn(async () => CHECKOUT);
      const refused = await runAuthorizedSignup(db.database, await yes(seeded), {
        browserUseSignup: { run },
      });
      expect(refused.outcome).toBe('needs_login');
      expect(refused.browserUse).toMatchObject({
        detail: 'no_provider_session',
        liveViewUrl: null,
      });
      expect(run).not.toHaveBeenCalled();

      await addOffer(seeded, ACTIVENET);
      await withProviderSession(seeded);
      const own = await runAuthorizedSignup(db.database, await yes(seeded), {
        browserUseSignup: { run },
      });
      expect(own.outcome).toBe('reached_checkout');
      expect(run).toHaveBeenCalledTimes(1);
    });

    async function setSpentUsd(familyId: string, usd: string) {
      await db.database.update(schema.authorizedSignupOffers).set({ browserUseCostUsd: null });
      await db.database
        .update(schema.authorizedSignupOffers)
        .set({ browserUseCostUsd: usd })
        .where(eq(schema.authorizedSignupOffers.familyId, familyId));
    }

    it('stops before Browser Use once the $25 registration reserve cannot cover a worst-case run', async () => {
      // The all-time reserve. The month cap that replaces it is lit in its own describe below.
      vi.stubEnv(REGISTRATION_MONTHLY_SPEND_CAP_ENABLED_ENV, '');
      const seeded = await familyWithOffer({ ageMonths: 36, url: ACTIVENET });
      await withProviderSession(seeded);
      // 20.5 spent + 5 allowance (3 signup + 1 payment + 1 browser/proxy) would pass 25.
      await setSpentUsd(seeded.familyId, '20.500000');
      const run = vi.fn(async () => CHECKOUT);
      const result = await runAuthorizedSignup(db.database, await yes(seeded), {
        browserUseSignup: { run },
      });
      expect(BROWSER_USE_REGISTRATION_RESERVE_USD).toBe(25);
      expect(result.outcome).toBe('error');
      expect(result.browserUse?.detail).toBe('spend_reserve_reached');
      expect(run).not.toHaveBeenCalled();
      expect(await browserUseRegistrationSpendUsd(db.database)).toBeCloseTo(20.5);
    });

    it('still runs Browser Use while the worst-case run fits under the reserve', async () => {
      const seeded = await familyWithOffer({ ageMonths: 36, url: ACTIVENET });
      await withProviderSession(seeded);
      await setSpentUsd(seeded.familyId, '0.000000');
      const run = vi.fn(async () => CHECKOUT);
      const result = await runAuthorizedSignup(db.database, await yes(seeded), {
        browserUseSignup: { run },
      });
      expect(run).toHaveBeenCalledTimes(1);
      expect(result.outcome).toBe('reached_checkout');
      // A live-view handoff has no final session cost yet: the allowance stays held.
      expect(await browserUseRegistrationSpendUsd(db.database)).toBeCloseTo(
        BROWSER_USE_RUN_ALLOWANCE_USD,
      );
    });

    it('replaces the held allowance with the real session cost once the browser stopped', async () => {
      const seeded = await familyWithOffer({ ageMonths: 36, url: ACTIVENET });
      await withProviderSession(seeded);
      await setSpentUsd(seeded.familyId, '0.000000');
      const run = vi.fn(async () => ({
        ...CHECKOUT,
        outcome: 'needs_human' as const,
        liveViewUrl: null,
        sessionCostUsd: '0.412000',
      }));
      await runAuthorizedSignup(db.database, await yes(seeded), {
        browserUseSignup: { run },
      });
      expect(await browserUseRegistrationSpendUsd(db.database)).toBeCloseTo(0.412);
    });

    it('releases the held allowance when the engine throws before any session', async () => {
      const seeded = await familyWithOffer({ ageMonths: 36, url: ACTIVENET });
      await withProviderSession(seeded);
      await setSpentUsd(seeded.familyId, '0.000000');
      const run = vi.fn(async () => {
        throw new BrowserUseEngineThrew(new Error('browser setup failed'), {
          runId: null,
          sessionId: null,
          browserId: null,
          sessionCostUsd: null,
        });
      });
      const result = await runAuthorizedSignup(db.database, await yes(seeded), {
        browserUseSignup: { run },
      });
      expect(result.browserUse?.detail).toBe('engine_threw');
      expect(await browserUseRegistrationSpendUsd(db.database)).toBe(0);
    });

    it('settles ten cheap checkouts to their session costs, under the reserve', async () => {
      vi.stubEnv(REGISTRATION_MONTHLY_SPEND_CAP_ENABLED_ENV, '');
      const cheap = [0.005, 0.02, 0.05, 0.012, 0.008, 0.031, 0.019, 0.044, 0.007, 0.025];
      let n = 0;
      const readSessionCost = vi.fn(async (sessionId: string) => {
        expect(sessionId).toBe(CHECKOUT.sessionId);
        const cost = cheap[n];
        n += 1;
        return cost === undefined ? null : cost.toFixed(6);
      });
      for (const _cost of cheap) {
        const seeded = await familyWithOffer({ ageMonths: 36, url: ACTIVENET });
        await withProviderSession(seeded);
        const run = vi.fn(async () => CHECKOUT);
        const result = await runAuthorizedSignup(db.database, await yes(seeded), {
          browserUseSignup: { run },
          readSessionCost,
        });
        expect(result.outcome).toBe('reached_checkout');
        expect(run).toHaveBeenCalledTimes(1);
      }
      expect(readSessionCost).toHaveBeenCalledTimes(cheap.length);
      const sum = cheap.reduce((total, cost) => total + cost, 0);
      expect(await browserUseRegistrationSpendUsd(db.database)).toBeCloseTo(sum);
      // Five held allowances of $5 would already fill the $25 reserve. These did not.
      expect(sum).toBeLessThan(1);
    });

    it('blocks the next run when the settled cost leaves no room for another allowance', async () => {
      vi.stubEnv(REGISTRATION_MONTHLY_SPEND_CAP_ENABLED_ENV, '');
      const seeded = await familyWithOffer({ ageMonths: 36, url: ACTIVENET });
      await withProviderSession(seeded);
      const readSessionCost = vi.fn(async () => '21.000000');
      const run = vi.fn(async () => CHECKOUT);
      const first = await runAuthorizedSignup(db.database, await yes(seeded), {
        browserUseSignup: { run },
        readSessionCost,
      });
      expect(first.outcome).toBe('reached_checkout');
      expect(await browserUseRegistrationSpendUsd(db.database)).toBeCloseTo(21);

      const next = await familyWithOffer({ ageMonths: 36, url: ACTIVENET });
      await withProviderSession(next);
      const blocked = vi.fn(async () => CHECKOUT);
      const second = await runAuthorizedSignup(db.database, await yes(next), {
        browserUseSignup: { run: blocked },
        readSessionCost,
      });
      expect(second.browserUse?.detail).toBe('spend_reserve_reached');
      expect(blocked).not.toHaveBeenCalled();
      expect(await browserUseRegistrationSpendUsd(db.database)).toBeCloseTo(21);
    });

    it('releases a run that never started, and a later cheap run still starts', async () => {
      vi.stubEnv(REGISTRATION_MONTHLY_SPEND_CAP_ENABLED_ENV, '');
      const seeded = await familyWithOffer({ ageMonths: 36, url: ACTIVENET });
      await withProviderSession(seeded);
      const readSessionCost = vi.fn(async () => '9.000000');
      const run = vi.fn(async () => {
        throw new BrowserUseEngineThrew(new Error('browser setup failed'), {
          runId: null,
          sessionId: null,
          browserId: null,
          sessionCostUsd: null,
        });
      });
      const missed = await runAuthorizedSignup(db.database, await yes(seeded), {
        browserUseSignup: { run },
        readSessionCost,
      });
      expect(missed.browserUse?.detail).toBe('engine_threw');
      expect(readSessionCost).not.toHaveBeenCalled();
      expect(await browserUseRegistrationSpendUsd(db.database)).toBe(0);

      const next = await familyWithOffer({ ageMonths: 36, url: ACTIVENET });
      await withProviderSession(next);
      readSessionCost.mockResolvedValue('0.020000');
      const again = vi.fn(async () => CHECKOUT);
      const second = await runAuthorizedSignup(db.database, await yes(next), {
        browserUseSignup: { run: again },
        readSessionCost,
      });
      expect(second.outcome).toBe('reached_checkout');
      expect(again).toHaveBeenCalledTimes(1);
      expect(await browserUseRegistrationSpendUsd(db.database)).toBeCloseTo(0.02);
    });

    it('keeps the held allowance when the engine throws after a session started', async () => {
      const seeded = await familyWithOffer({ ageMonths: 36, url: ACTIVENET });
      await withProviderSession(seeded);
      await setSpentUsd(seeded.familyId, '0.000000');
      const run = vi.fn(async () => {
        throw new BrowserUseEngineThrew(new Error('worker killed'), {
          runId: 'run-started',
          sessionId: 'session-started',
          browserId: null,
          sessionCostUsd: null,
        });
      });
      const result = await runAuthorizedSignup(db.database, await yes(seeded), {
        browserUseSignup: { run },
      });
      expect(result.browserUse?.detail).toBe('engine_threw');
      expect(result.browserUse?.sessionId).toBe('session-started');
      expect(await browserUseRegistrationSpendUsd(db.database)).toBeCloseTo(
        BROWSER_USE_RUN_ALLOWANCE_USD,
      );
    });

    it('settles to the real session cost when a throw after a session could read it', async () => {
      const seeded = await familyWithOffer({ ageMonths: 36, url: ACTIVENET });
      await withProviderSession(seeded);
      await setSpentUsd(seeded.familyId, '0.000000');
      const run = vi.fn(async () => {
        throw new BrowserUseEngineThrew(new Error('worker killed'), {
          runId: 'run-started',
          sessionId: 'session-started',
          browserId: null,
          sessionCostUsd: '0.250000',
        });
      });
      await runAuthorizedSignup(db.database, await yes(seeded), {
        browserUseSignup: { run },
      });
      expect(await browserUseRegistrationSpendUsd(db.database)).toBeCloseTo(0.25);
    });

    describe('season slot counts a provider attempt (VIL-704)', () => {
      async function attempted(familyId: string) {
        const [row] = await db.database
          .select({ attempted: schema.familySignupHelpSeasons.attempted })
          .from(schema.familySignupHelpSeasons)
          .where(eq(schema.familySignupHelpSeasons.familyId, familyId));
        return row?.attempted ?? 0;
      }

      function preSessionThrow() {
        return vi.fn(async (): Promise<BrowserUseSignupResult> => {
          throw new BrowserUseEngineThrew(new Error('browser setup failed'), {
            runId: null,
            sessionId: null,
            browserId: null,
            sessionCostUsd: null,
          });
        });
      }

      it('a pre-session throw leaves attempted unchanged and the next yes still runs', async () => {
        vi.stubEnv('MAX_ENTITLEMENTS_ENABLED', 'true');
        vi.stubEnv('SIGNUP_HELP_SLOT_RELEASE_ENABLED', 'true');
        const seeded = await familyWithOffer({ ageMonths: 36, url: ACTIVENET });
        await withProviderSession(seeded);
        const run = preSessionThrow();
        const thrown = await runAuthorizedSignup(db.database, await yes(seeded), {
          browserUseSignup: { run },
        });
        expect(thrown.browserUse?.detail).toBe('engine_threw');
        expect(await attempted(seeded.familyId)).toBe(0);
        await addOffer(seeded, ACTIVENET);
        run.mockImplementation(async () => CHECKOUT);
        const next = await runAuthorizedSignup(db.database, await yes(seeded), {
          browserUseSignup: { run },
        });
        expect(next).toMatchObject({ claimed: true, outcome: 'reached_checkout' });
        expect(await attempted(seeded.familyId)).toBe(1);
      });

      it('a provider-side failure still counts', async () => {
        vi.stubEnv('MAX_ENTITLEMENTS_ENABLED', 'true');
        vi.stubEnv('SIGNUP_HELP_SLOT_RELEASE_ENABLED', 'true');
        const seeded = await familyWithOffer({ ageMonths: 36, url: ACTIVENET });
        await withProviderSession(seeded);
        const run = vi.fn(async () => {
          throw new BrowserUseEngineThrew(new Error('worker killed'), {
            runId: 'run-started',
            sessionId: 'session-started',
            browserId: null,
            sessionCostUsd: null,
          });
        });
        await runAuthorizedSignup(db.database, await yes(seeded), {
          browserUseSignup: { run },
        });
        expect(await attempted(seeded.familyId)).toBe(1);
      });

      it.each([
        ['true', 'needs_login', 'no_provider_session', 0, 0],
        ['', 'error', 'api_error', 1, 1],
      ])(
        'hardening %j: a capture of another site on the real engine ends %s (%s), slots used %i',
        async (hardening, outcome, detail, slots, requests) => {
          vi.stubEnv('MAX_ENTITLEMENTS_ENABLED', 'true');
          vi.stubEnv('SIGNUP_HELP_SLOT_RELEASE_ENABLED', 'true');
          vi.stubEnv('BROWSER_USE_SIGNUP_HARDENING_ENABLED', hardening);
          const seeded = await familyWithOffer({ ageMonths: 36, url: ACTIVENET });
          await storeProviderSession(db.database, {
            familyId: seeded.familyId,
            parentUserId: seeded.parentUserId,
            providerHost: new URL(ACTIVENET).hostname,
            storageState: { cookies: [{ name: 'sid', value: 'c', domain: '.bank.example' }] },
            capturedAt: new Date(NOW.getTime() - 60 * 60 * 1000),
          });
          await setSpentUsd(seeded.familyId, '0.000000');
          const fetchImpl = vi.fn(async () => Response.json({}, { status: 503 }));
          const result = await runAuthorizedSignup(db.database, await yes(seeded), {
            browserUseSignup: {
              run: (input) =>
                runBrowserUseSignup(input, {
                  api: browserUseApi({ apiKey: 'test-key', fetch: fetchImpl }),
                  seeder: { seed: async () => undefined },
                  loadTask: async (skill) => skill,
                  sleep: async () => undefined,
                  now: () => NOW,
                }),
            },
          });
          expect(result.outcome).toBe(outcome);
          expect(result.browserUse?.detail).toBe(detail);
          expect(fetchImpl).toHaveBeenCalledTimes(requests);
          expect(await attempted(seeded.familyId)).toBe(slots);
          expect(await browserUseRegistrationSpendUsd(db.database)).toBe(0);
        },
      );

      it('gives the slot back when the page is not open yet, even if a session exists', async () => {
        vi.stubEnv('MAX_ENTITLEMENTS_ENABLED', 'true');
        vi.stubEnv('SIGNUP_HELP_SLOT_RELEASE_ENABLED', 'true');
        const seeded = await familyWithOffer({ ageMonths: 36, url: ACTIVENET });
        await withProviderSession(seeded);
        const run = vi.fn(async () => ({
          ...CHECKOUT,
          outcome: 'rush' as const,
          detail: 'timed_open' as const,
          opensAt: 'Monday, January 5 at 7:00 AM',
        }));
        const result = await runAuthorizedSignup(db.database, await yes(seeded), {
          browserUseSignup: { run },
        });
        expect(result.browserUse?.outcome).toBe('rush');
        expect(result.browserUse?.sessionId).toBe(CHECKOUT.sessionId);
        expect(await attempted(seeded.familyId)).toBe(0);
      });

      it('keeps the slot when the release flag is not exactly true', async () => {
        vi.stubEnv('MAX_ENTITLEMENTS_ENABLED', 'true');
        vi.stubEnv('SIGNUP_HELP_SLOT_RELEASE_ENABLED', 'true\n');
        const seeded = await familyWithOffer({ ageMonths: 36, url: ACTIVENET });
        await withProviderSession(seeded);
        await runAuthorizedSignup(db.database, await yes(seeded), {
          browserUseSignup: { run: preSessionThrow() },
        });
        expect(await attempted(seeded.familyId)).toBe(1);
      });

      it('keeps the slot when a throw does not say whether a session started', async () => {
        vi.stubEnv('MAX_ENTITLEMENTS_ENABLED', 'true');
        vi.stubEnv('SIGNUP_HELP_SLOT_RELEASE_ENABLED', 'true');
        const seeded = await familyWithOffer({ ageMonths: 36, url: ACTIVENET });
        await withProviderSession(seeded);
        const run = vi.fn(async () => {
          throw new Error('unknown runner failure');
        });
        await runAuthorizedSignup(db.database, await yes(seeded), {
          browserUseSignup: { run },
        });
        expect(await attempted(seeded.familyId)).toBe(1);
      });
    });

    it('keeps the held allowance when a runner throws without saying whether a session started', async () => {
      const seeded = await familyWithOffer({ ageMonths: 36, url: ACTIVENET });
      await withProviderSession(seeded);
      await setSpentUsd(seeded.familyId, '0.000000');
      const run = vi.fn(async () => {
        throw new Error('unknown runner failure');
      });
      const result = await runAuthorizedSignup(db.database, await yes(seeded), {
        browserUseSignup: { run },
      });
      expect(result.browserUse?.detail).toBe('engine_threw');
      expect(await browserUseRegistrationSpendUsd(db.database)).toBeCloseTo(
        BROWSER_USE_RUN_ALLOWANCE_USD,
      );
    });

    it('never starts Browser Use when the spend total cannot be read', async () => {
      vi.stubEnv(REGISTRATION_MONTHLY_SPEND_CAP_ENABLED_ENV, '');
      const seeded = await familyWithOffer({ ageMonths: 36, url: ACTIVENET });
      await withProviderSession(seeded);
      await setSpentUsd(seeded.familyId, '0.000000');
      const run = vi.fn(async () => CHECKOUT);
      const realTransaction = db.database.transaction.bind(db.database);
      const spy = vi.spyOn(db.database, 'transaction').mockImplementation((async (
        fn: (tx: unknown) => Promise<unknown>,
      ) =>
        realTransaction(async (tx) =>
          fn(
            new Proxy(tx, {
              get(target, prop, receiver) {
                if (prop === 'select') {
                  return () => ({ from: async () => [{ total: 'not-a-number' }] });
                }
                return Reflect.get(target, prop, receiver);
              },
            }),
          ),
        )) as never);
      try {
        const result = await runAuthorizedSignup(db.database, await yes(seeded), {
          browserUseSignup: { run },
        });
        expect(result.browserUse?.detail).toBe('spend_reserve_reached');
      } finally {
        spy.mockRestore();
      }
      expect(run).not.toHaveBeenCalled();
    });

    it('names a missing engine as not_configured', async () => {
      const seeded = await familyWithOffer({ ageMonths: 36, url: ACTIVENET });
      await withProviderSession(seeded);
      const result = await runAuthorizedSignup(db.database, await yes(seeded), {
        browserUseSignup: null,
      });
      expect(result.outcome).toBe('error');
      expect(result.browserUse?.detail).toBe('not_configured');
    });

    it('keeps the engine off and uses the browser path when the flag is not exactly true', async () => {
      vi.stubEnv('BROWSER_USE_SIGNUP_ENABLED', 'TRUE');
      const seeded = await familyWithOffer({ ageMonths: 36 });
      const { browser, calls } = browserFor(SAFE);
      const run = vi.fn(async () => CHECKOUT);
      await runAuthorizedSignup(db.database, await yes(seeded), {
        browser,
        browserUseSignup: { run },
      });
      expect(run).not.toHaveBeenCalled();
      expect(calls.opened).toBe(1);
    });

    describe('a parent who says yes always hears what happened (VIL-558)', () => {
      const REC = 'https://register.example-rec.test/activity/42';
      const REC_HOST = signupProviderHost(new URL(REC).hostname);
      const LIVE = CHECKOUT.liveViewUrl;

      async function inboundYes(
        seeded: { familyId: string; parentUserId: string },
        inGroup: boolean | null,
        channel: 'imessage' | 'sms' = 'imessage',
        providerChatId: string | null = null,
      ): Promise<string> {
        const [row] = await db.database
          .insert(schema.channelMessages)
          .values({
            familyId: seeded.familyId,
            parentUserId: seeded.parentUserId,
            channel,
            direction: 'in',
            category: 'reply',
            status: 'delivered',
            body: 'Yes, sign us up',
            inGroup,
            providerChatId,
            sentAt: NOW,
          })
          .returning({ id: schema.channelMessages.id });
        if (!row) throw new Error('inboundYes: insert returned no row');
        return row.id;
      }

      async function seededPack(seeded: { familyId: string; parentUserId: string }) {
        const [child] = await db.database
          .select({ id: schema.children.id })
          .from(schema.children)
          .where(eq(schema.children.familyId, seeded.familyId));
        if (!child) throw new Error('seededPack: no child');
        const identity = await loadSignupIdentity(db.database, {
          familyId: seeded.familyId,
          childId: child.id,
          parentUserId: seeded.parentUserId,
          now: NOW,
        });
        if (!identity) throw new Error('seededPack: no identity');
        return signupInfoPack(identity);
      }

      async function reportAudit(familyId: string): Promise<Record<string, unknown>> {
        const rows = await db.database
          .select({ after: schema.auditLog.after })
          .from(schema.auditLog)
          .where(eq(schema.auditLog.familyId, familyId));
        const report = rows
          .map((row) => row.after as Record<string, unknown>)
          .find((after) => after.step === 'report');
        if (!report) throw new Error('reportAudit: no report row');
        return report;
      }

      function engineSays(overrides: Partial<BrowserUseSignupResult>) {
        return vi.fn(async (): Promise<BrowserUseSignupResult> => ({ ...CHECKOUT, ...overrides }));
      }

      const UNRESOLVED_LINE = 'authorized signup: yes thread unresolved, details withheld';
      let info: MockInstance<typeof console.info>;
      beforeEach(() => {
        info = vi.spyOn(console, 'info').mockImplementation(() => {});
      });
      afterEach(() => {
        info.mockRestore();
      });
      function unresolvedLines() {
        return info.mock.calls.filter((call) => call[1] === UNRESOLVED_LINE);
      }

      it('speaks needs_login on a 1:1 yes: the link, the prepared details, no run', async () => {
        const seeded = await familyWithOffer({ ageMonths: 36, url: REC });
        const messageId = await inboundYes(seeded, false);
        const run = vi.fn(async () => CHECKOUT);
        const outcomeWriter = echoOutcomeWriter();
        const result = await runAuthorizedSignup(db.database, await yes(seeded, messageId), {
          browserUseSignup: { run },
          outcomeWriter,
        });
        const pack = await seededPack(seeded);
        expect(pack).toContainEqual({ slot: 'child_first_name', value: 'Ada' });
        expect(result.withheld).toBeUndefined();
        expect(unresolvedLines()).toEqual([]);
        // No saved login: fixed words, the registration link and the sign-in step left.
        expect(pack.length).toBeGreaterThan(0);
        expect(outcomeWriter.facts).toHaveLength(0);
        expect(result).toMatchObject({
          claimed: true,
          outcome: 'needs_login',
          deliverOnThread: true,
        });
        expect(result.reply).toContain(REC);
        expect(result.reply).toMatch(/sign in to your account/);
        expect(result.reply).not.toMatch(/can(?:'|’)t|cannot/i);
        expect(result.browserUse?.detail).toBe('no_provider_session');
        expect(run).not.toHaveBeenCalled();
      });

      it('a yes typed in the co-parent group answers no ask: nothing runs, nothing is written', async () => {
        const seeded = await familyWithOffer({ ageMonths: 36, url: REC });
        const groupId = await inboundYes(seeded, true);
        const outcomeWriter = echoOutcomeWriter();
        const run = vi.fn(async () => CHECKOUT);
        const result = await runAuthorizedSignup(db.database, await yes(seeded, groupId), {
          browserUseSignup: { run },
          outcomeWriter,
        });
        expect(result).toMatchObject({
          claimed: false,
          outcome: 'asks_held_for_private',
          reply: null,
        });
        expect(run).not.toHaveBeenCalled();
        expect(outcomeWriter.facts).toEqual([]);
        expect(await audits(seeded.familyId)).not.toContain('"step":"browser_use"');

        // Positive control: the same yes in the asker's own 1:1 is answered.
        const direct = await runAuthorizedSignup(
          db.database,
          await yes(seeded, await inboundYes(seeded, false)),
          { browserUseSignup: { run }, outcomeWriter },
        );
        expect(direct).toMatchObject({ claimed: true, outcome: 'needs_login' });
        expect(direct.reply).toContain(REC);
      });

      it('a yes in a thread it cannot identify answers no ask: unknown id, or no group bit on iMessage', async () => {
        for (const messageId of ['msg-not-a-row', null] as const) {
          const seeded = await familyWithOffer({ ageMonths: 36, url: REC });
          const id = messageId ?? (await inboundYes(seeded, null, 'imessage'));
          const outcomeWriter = echoOutcomeWriter();
          const result = await runAuthorizedSignup(db.database, await yes(seeded, id), {
            browserUseSignup: { run: vi.fn(async () => CHECKOUT) },
            outcomeWriter,
          });
          expect(result).toMatchObject({ claimed: false, outcome: 'asks_held_for_private' });
          expect(outcomeWriter.facts).toEqual([]);
        }
        // Positive control: SMS has no group, so a null bit there is a 1:1.
        const seeded = await familyWithOffer({ ageMonths: 36, url: REC });
        const smsId = await inboundYes(seeded, null, 'sms');
        const outcomeWriter = echoOutcomeWriter();
        await runAuthorizedSignup(db.database, await yes(seeded, smsId), {
          browserUseSignup: { run: vi.fn(async () => CHECKOUT) },
          outcomeWriter,
        });
        expect(outcomeWriter.facts).toHaveLength(0);
      });

      it('a yes from an iMessage chat it cannot place answers no ask, and nothing runs', async () => {
        const seeded = await familyWithOffer({ ageMonths: 36, url: REC });
        const outcomeWriter = echoOutcomeWriter();
        const run = vi.fn(async () => CHECKOUT);
        const result = await runAuthorizedSignup(
          db.database,
          await yes(seeded, await inboundYes(seeded, null, 'imessage', 'chat-unknown-vil558')),
          { browserUseSignup: { run }, outcomeWriter },
        );
        expect(result).toMatchObject({ claimed: false, outcome: 'asks_held_for_private' });
        expect(run).not.toHaveBeenCalled();
        expect(outcomeWriter.facts).toEqual([]);
      });

      it('sends nothing to the writer when the private door is held, and still audits the turn', async () => {
        async function familyWithGroupAndYes(chatId: string) {
          const seeded = await familyWithOffer({ ageMonths: 36, url: REC });
          await db.database
            .update(schema.families)
            .set({ linqGroupChatId: chatId })
            .where(eq(schema.families.id, seeded.familyId));
          return { seeded, messageId: await inboundYes(seeded, false) };
        }
        // A 1:1 yes carries the pack, which never goes to the group; with no thread the
        // parent opened, that door is held. The family's group is no door for an
        // unclassified result (VIL-565), so the hold comes before the browser runs.
        const held = await familyWithGroupAndYes('group-chat-vil558-held');
        const heldWriter = echoOutcomeWriter();
        const heldRun = vi.fn(async () => CHECKOUT);
        const result = await runAuthorizedSignup(
          db.database,
          { ...(await yes(held.seeded, held.messageId)), existingThread: false },
          { browserUseSignup: { run: heldRun }, outcomeWriter: heldWriter },
        );
        expect(heldWriter.facts).toEqual([]);
        expect(heldRun).not.toHaveBeenCalled();
        expect(result).toMatchObject({
          claimed: true,
          outcome: 'would_initiate_1_1',
          reply: null,
          deliverOnThread: false,
        });
        expect(result.unsent).toBeUndefined();
        const heldAudits = await db.database
          .select({ after: schema.auditLog.after })
          .from(schema.auditLog)
          .where(eq(schema.auditLog.familyId, held.seeded.familyId));
        expect(heldAudits.map((row) => row.after)).toContainEqual(
          expect.objectContaining({ step: 'door', reason: 'would_initiate_1_1' }),
        );

        // Positive control: the same 1:1 yes on the thread the parent opened reaches the writer.
        const open = await familyWithGroupAndYes('group-chat-vil558-open');
        const openWriter = echoOutcomeWriter();
        await runAuthorizedSignup(db.database, await yes(open.seeded, open.messageId), {
          browserUseSignup: { run: vi.fn(async () => CHECKOUT) },
          outcomeWriter: openWriter,
        });
        expect(openWriter.facts).toHaveLength(0);
      });

      it('an unplaced yes writes no browser_use audit row; a 1:1 yes writes one naming nothing withheld', async () => {
        async function browserUseAudits(familyId: string): Promise<Record<string, unknown>[]> {
          const rows = await db.database
            .select({ after: schema.auditLog.after })
            .from(schema.auditLog)
            .where(eq(schema.auditLog.familyId, familyId));
          return rows
            .map((item) => item.after as Record<string, unknown>)
            .filter((after) => after.step === 'browser_use');
        }
        const unplaced = await familyWithOffer({ ageMonths: 36, url: REC });
        await runAuthorizedSignup(
          db.database,
          await yes(unplaced, await inboundYes(unplaced, null, 'imessage', 'chat-unknown-vil558')),
          {
            browserUseSignup: { run: vi.fn(async () => CHECKOUT) },
            outcomeWriter: echoOutcomeWriter(),
          },
        );
        expect(await browserUseAudits(unplaced.familyId)).toEqual([]);

        // Positive control: a 1:1 yes runs, and its row names nothing withheld.
        const direct = await familyWithOffer({ ageMonths: 36, url: REC });
        await runAuthorizedSignup(db.database, await yes(direct, await inboundYes(direct, false)), {
          browserUseSignup: { run: vi.fn(async () => CHECKOUT) },
          outcomeWriter: echoOutcomeWriter(),
        });
        const directRows = await browserUseAudits(direct.familyId);
        expect(directRows).toHaveLength(1);
        expect(directRows[0]).toMatchObject({ outcome: 'needs_login' });
        expect(directRows[0]).not.toHaveProperty('withheld');
      });

      it("a valid id that is not this family's own inbound yes answers no ask", async () => {
        const unplaced: Array<
          (seeded: { familyId: string; parentUserId: string }) => Promise<string>
        > = [
          // No row at all.
          async () => randomUUID(),
          // Another family's 1:1 yes.
          async () => inboundYes(await familyWithOffer({ ageMonths: 36, url: REC }), false),
          // Hale's own outbound row in this family, marked 1:1.
          async (seeded) => {
            const [row] = await db.database
              .insert(schema.channelMessages)
              .values({
                familyId: seeded.familyId,
                parentUserId: seeded.parentUserId,
                channel: 'imessage',
                direction: 'out',
                category: 'reply',
                status: 'delivered',
                inGroup: false,
                sentAt: NOW,
              })
              .returning({ id: schema.channelMessages.id });
            if (!row) throw new Error('outbound insert returned no row');
            return row.id;
          },
        ];
        for (const idFor of unplaced) {
          const seeded = await familyWithOffer({ ageMonths: 36, url: REC });
          const outcomeWriter = echoOutcomeWriter();
          const result = await runAuthorizedSignup(
            db.database,
            await yes(seeded, await idFor(seeded)),
            {
              browserUseSignup: { run: vi.fn(async () => CHECKOUT) },
              outcomeWriter,
            },
          );
          expect(result).toMatchObject({ claimed: false, outcome: 'asks_held_for_private' });
          expect(outcomeWriter.facts).toEqual([]);
        }
        // Positive control: this family's own 1:1 inbound yes is answered.
        const seeded = await familyWithOffer({ ageMonths: 36, url: REC });
        const outcomeWriter = echoOutcomeWriter();
        const result = await runAuthorizedSignup(
          db.database,
          await yes(seeded, await inboundYes(seeded, false)),
          { browserUseSignup: { run: vi.fn(async () => CHECKOUT) }, outcomeWriter },
        );
        expect(result.reply).toContain(REC);
        expect(result.withheld).toBeUndefined();
      });

      it('a group yes starts no browser, so no live view; a 1:1 yes gets it with the minutes left', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        try {
          const t = new Date('2026-10-05T12:00:00.000Z');
          vi.setSystemTime(t);
          const holdExpiresAt = new Date(t.getTime() + 10 * 60_000);

          const inGroup = await familyWithOffer({ ageMonths: 36, url: REC });
          await withProviderSession(inGroup, REC_HOST);
          const groupWriter = echoOutcomeWriter();
          const groupRun = engineSays({ holdExpiresAt });
          const groupResult = await runAuthorizedSignup(
            db.database,
            await yes(inGroup, await inboundYes(inGroup, true)),
            {
              browserUseSignup: { run: groupRun },
              outcomeWriter: groupWriter,
            },
          );
          expect(groupResult).toMatchObject({
            claimed: false,
            outcome: 'asks_held_for_private',
            reply: null,
          });
          expect(groupRun).not.toHaveBeenCalled();
          expect(groupWriter.facts).toEqual([]);

          const direct = await familyWithOffer({ ageMonths: 36, url: REC });
          await withProviderSession(direct, REC_HOST);
          const directWriter = echoOutcomeWriter();
          const directResult = await runAuthorizedSignup(
            db.database,
            await yes(direct, await inboundYes(direct, false)),
            {
              browserUseSignup: { run: engineSays({ holdExpiresAt }) },
              outcomeWriter: directWriter,
            },
          );
          expect(directWriter.facts[0]).toMatchObject({
            outcome: 'reached_checkout',
            reason: null,
            link: LIVE,
            linkIs: 'live_browser',
            holdMinutes: 10,
          });
          expect(directWriter.facts[0]?.pack ?? []).toEqual([]);
          expect(directResult).toMatchObject({ deliverOnThread: true });
          expect(directResult.reply).toContain('fixture-live-view-token');
          expect(await audits(direct.familyId)).not.toContain('fixture-live-view-token');
        } finally {
          vi.useRealTimers();
        }
      });

      it('sends private facts after a 1:1 yes on that thread, never through the family group', async () => {
        const seeded = await familyWithOffer({ ageMonths: 36, url: REC });
        await db.database
          .update(schema.families)
          .set({ linqGroupChatId: 'group-chat-vil558' })
          .where(eq(schema.families.id, seeded.familyId));
        await withProviderSession(seeded, REC_HOST);
        const deliverGroup = vi.fn(async () => 'sent' as const);
        const result = await runAuthorizedSignup(
          db.database,
          await yes(seeded, await inboundYes(seeded, false)),
          { browserUseSignup: { run: engineSays({}) }, deliverGroup },
        );
        expect(deliverGroup).not.toHaveBeenCalled();
        expect(result.deliverOnThread).toBe(true);
        expect(result.reply).toContain('fixture-live-view-token');

        // Control: an outcome with nothing private is still delivered, on the thread the parent
        // opened. The family's group is no door for a result that names no content class
        // (VIL-565), so the group spy stays silent there too.
        const other = await familyWithOffer({ ageMonths: 36, url: REC });
        await db.database
          .update(schema.families)
          .set({ linqGroupChatId: 'group-chat-vil558-b' })
          .where(eq(schema.families.id, other.familyId));
        await withProviderSession(other, REC_HOST);
        const groupSpy = vi.fn(async () => 'sent' as const);
        const outcomeWriter = echoOutcomeWriter();
        const soldOut = await runAuthorizedSignup(
          db.database,
          await yes(other, await inboundYes(other, false)),
          {
            browserUseSignup: {
              run: engineSays({ outcome: 'sold_out', liveViewUrl: null }),
            },
            deliverGroup: groupSpy,
            outcomeWriter,
          },
        );
        expect(groupSpy).not.toHaveBeenCalled();
        expect(soldOut.outcome).toBe('sold_out');
        expect(soldOut.deliverOnThread).toBe(true);
        expect(outcomeWriter.facts[0]).toMatchObject({
          outcome: 'sold_out',
          reason: null,
          audience: 'direct',
        });
        expect(outcomeWriter.facts[0]?.pack ?? []).toEqual([]);
      });

      it('speaks every absent-engine outcome with its reason and the details on a 1:1 yes', async () => {
        vi.stubEnv(REGISTRATION_MONTHLY_SPEND_CAP_ENABLED_ENV, '');
        const cases = [
          { detail: 'not_configured', deps: { browserUseSignup: null }, session: true },
          {
            detail: 'engine_threw',
            deps: {
              browserUseSignup: {
                run: vi.fn(async () => {
                  throw new Error('runner failure');
                }),
              },
            },
            session: true,
          },
          {
            detail: 'spend_reserve_reached',
            deps: { browserUseSignup: { run: vi.fn(async () => CHECKOUT) } },
            session: true,
            // Past the $25 reserve once a worst-case run is added (see the reserve cases above).
            spentUsd: '20.500000',
          },
        ] as const;
        for (const item of cases) {
          const seeded = await familyWithOffer({ ageMonths: 36, url: REC });
          if (item.session) await withProviderSession(seeded, REC_HOST);
          if ('spentUsd' in item) await setSpentUsd(seeded.familyId, item.spentUsd);
          const outcomeWriter = echoOutcomeWriter();
          const result = await runAuthorizedSignup(
            db.database,
            await yes(seeded, await inboundYes(seeded, false)),
            { ...item.deps, outcomeWriter },
          );
          if (item.detail === 'engine_threw') {
            expect(outcomeWriter.facts).toHaveLength(1);
            expect(outcomeWriter.facts[0]).toMatchObject({
              outcome: 'error',
              reason: item.detail,
              confirmed: false,
              link: REC,
              linkIs: 'registration_page',
              holdMinutes: null,
              pack: await seededPack(seeded),
            });
            expect(outcomeWriter.facts[0]?.pack).toContainEqual({
              slot: 'child_first_name',
              value: 'Ada',
            });
          } else {
            // Never started: fixed words, the registration link and the step left.
            expect(outcomeWriter.facts).toHaveLength(0);
            expect(result.reply).toContain(REC);
            expect(result.reply).toMatch(/complete the registration yourself/);
            expect(result.reply).not.toMatch(/can(?:'|’)t|cannot/i);
          }
          expect(result).toMatchObject({ outcome: 'error', deliverOnThread: true });
          expect(result.browserUse?.detail).toBe(item.detail);
        }
      });

      it('speaks a rush with the open time and the details to have ready', async () => {
        const seeded = await familyWithOffer({ ageMonths: 36, url: REC });
        await withProviderSession(seeded, REC_HOST);
        const outcomeWriter = echoOutcomeWriter();
        const result = await runAuthorizedSignup(
          db.database,
          await yes(seeded, await inboundYes(seeded, false)),
          {
            browserUseSignup: {
              run: engineSays({
                outcome: 'rush',
                detail: 'waiting_room',
                liveViewUrl: null,
                opensAt: '7:00 AM',
              }),
            },
            outcomeWriter,
          },
        );
        expect(outcomeWriter.facts[0]).toMatchObject({
          outcome: 'rush',
          reason: 'waiting_room',
          link: REC,
          linkIs: 'registration_page',
          rush: { signal: 'waiting_room', opensAt: '7:00 AM' },
        });
        expect(outcomeWriter.facts[0]?.pack).toContainEqual({
          slot: 'child_first_name',
          value: 'Ada',
        });
        expect(result.deliverOnThread).toBe(true);
      });

      it('claims a sign-up only with a confirmation number; without one it is unconfirmed', async () => {
        vi.stubEnv('BROWSER_USE_SIGNUP_PAYMENT_ENABLED', 'true');
        const paid = async (confirmationNumber: string | null) => {
          const seeded = await familyWithOffer({
            ageMonths: 36,
            url: REC,
            approvedPriceCents: 9800,
          });
          await withProviderSession(seeded, REC_HOST);
          const outcomeWriter = echoOutcomeWriter();
          await runAuthorizedSignup(
            db.database,
            await yes(seeded, await inboundYes(seeded, false)),
            {
              browserUseSignup: {
                run: engineSays({
                  outcome: 'completed',
                  liveViewUrl: null,
                  confirmationNumber,
                  amountChargedCents: 9800,
                }),
              },
              outcomeWriter,
            },
          );
          return outcomeWriter.facts[0];
        };
        const confirmed = await paid('R-55120');
        expect(confirmed).toMatchObject({
          outcome: 'completed',
          confirmed: true,
          link: '',
          linkIs: null,
        });
        expect(JSON.stringify(confirmed)).not.toContain('R-55120');
        const unconfirmed = await paid(null);
        expect(unconfirmed).toMatchObject({
          outcome: 'needs_human',
          reason: 'unconfirmed',
          confirmed: false,
          link: REC,
        });
        expect(unconfirmed?.pack ?? []).toEqual([]);
      });

      it('a run whose captcha solver could not be turned off pages #ops', async () => {
        const posted: string[] = [];
        vi.stubEnv('VERCEL_ENV', 'production');
        vi.stubEnv('OPS_SLACK_WEBHOOK_URL', 'https://hooks.slack.test/ops-fixture');
        vi.stubGlobal('fetch', async (_url: string, init?: { body?: string }) => {
          posted.push(JSON.parse(init?.body ?? '{}').text);
          return new Response('ok', { status: 200 });
        });
        for (const detail of ['api_error', 'captcha_solver'] as const) {
          const seeded = await familyWithOffer({ ageMonths: 36, url: REC });
          await withProviderSession(seeded, REC_HOST);
          await runAuthorizedSignup(
            db.database,
            await yes(seeded, await inboundYes(seeded, false)),
            {
              browserUseSignup: {
                run: engineSays({ outcome: 'error', detail, liveViewUrl: null }),
              },
              outcomeWriter: echoOutcomeWriter(),
            },
          );
          expect(
            posted.filter((text) => text.includes('registration_captcha_solver')),
          ).toHaveLength(detail === 'captcha_solver' ? 1 : 0);
        }
      });

      it('hands a captcha to the parent on the live browser, without the details', async () => {
        const seeded = await familyWithOffer({ ageMonths: 36, url: REC });
        await withProviderSession(seeded, REC_HOST);
        const outcomeWriter = echoOutcomeWriter();
        await runAuthorizedSignup(db.database, await yes(seeded, await inboundYes(seeded, false)), {
          browserUseSignup: {
            run: engineSays({ outcome: 'needs_human', detail: 'captcha' }),
          },
          outcomeWriter,
        });
        expect(outcomeWriter.facts[0]).toMatchObject({
          outcome: 'needs_human',
          reason: 'captcha',
          link: LIVE,
          linkIs: 'live_browser',
        });
        expect(outcomeWriter.facts[0]?.pack ?? []).toEqual([]);
      });

      it('names an unwritten reply and sends nothing; logs carry the outcome name only', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
          const seeded = await familyWithOffer({ ageMonths: 36, url: REC });
          const result = await runAuthorizedSignup(
            db.database,
            await yes(seeded, await inboundYes(seeded, false)),
            {
              browserUseSignup: { run: vi.fn(async () => CHECKOUT) },
              outcomeWriter: { write: async () => null },
            },
          );
          // No saved login is answered in fixed words, so a writer that returns nothing
          // no longer leaves the parent silent.
          expect(result).toMatchObject({
            claimed: true,
            outcome: 'needs_login',
            deliverOnThread: true,
          });
          expect(result.reply).toContain(REC);
          expect(result.unsent).toBeUndefined();
          const named = warn.mock.calls.filter(
            (call) => call[1] === 'authorized signup: outcome reply unwritten',
          );
          expect(named).toEqual([]);
          const logged = JSON.stringify(named);
          expect(logged).not.toContain(seeded.familyId);
          expect(logged).not.toContain('example-rec');
          expect(logged).not.toContain('Ada');
          expect(await reportAudit(seeded.familyId)).toMatchObject({
            outcome: 'needs_login',
            replied: true,
          });

          // Positive control: a written reply is not named unsent, and the audit says replied.
          const spoken = await familyWithOffer({ ageMonths: 36, url: REC });
          const ok = await runAuthorizedSignup(
            db.database,
            await yes(spoken, await inboundYes(spoken, false)),
            {
              browserUseSignup: { run: vi.fn(async () => CHECKOUT) },
              outcomeWriter: echoOutcomeWriter(),
            },
          );
          expect(ok.unsent).toBeUndefined();
          expect(ok.deliverOnThread).toBe(true);
          expect(await reportAudit(spoken.familyId)).toMatchObject({ replied: true });
        } finally {
          warn.mockRestore();
        }
      });

      it('gives the router a reply for a claimed yes, or names the turn unwritten', async () => {
        vi.stubEnv('BROWSER_USE_API_KEY', '');
        const turn = (seeded: { familyId: string; parentUserId: string }, messageId: string) => ({
          familyId: seeded.familyId,
          parentUserId: seeded.parentUserId,
          conversationId: 'conv-vil558',
          body: 'Yes, sign us up',
          now: NOW,
          send: async () => {
            throw new Error('handler must not send a 1:1 itself');
          },
          resolved: null,
          openQuestions: async () => [],
          inboundChannelMessageId: messageId,
        });
        const seeded = await familyWithOffer({ ageMonths: 36, url: REC });
        await withProviderSession(seeded, REC_HOST);
        const outcomeWriter = echoOutcomeWriter();
        const verdict = await authorizedSignupHandler({ outcomeWriter }).handle(
          db.database,
          turn(seeded, await inboundYes(seeded, false)),
        );
        expect(verdict.claimed).toBe(true);
        if (!verdict.claimed) return;
        expect(outcomeWriter.facts).toHaveLength(0);
        expect(verdict.outcome).toBe('error');
        expect(verdict.reply).toContain(REC);
        expect(verdict.reply).toMatch(/complete the registration yourself/);

        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
          const silent = await familyWithOffer({ ageMonths: 36, url: REC });
          await withProviderSession(silent, REC_HOST);
          const unwritten = await authorizedSignupHandler({
            outcomeWriter: { write: async () => null },
          }).handle(db.database, turn(silent, await inboundYes(silent, false)));
          expect(unwritten).toMatchObject({ claimed: true, outcome: 'error' });
          if (unwritten.claimed) expect(unwritten.reply).toContain(REC);
        } finally {
          warn.mockRestore();
        }
      });

      it("writes in the parent's one proactive language, else the family's", async () => {
        const languageFor = async (stored: string | null, family: string) => {
          const seeded = await familyWithOffer({ ageMonths: 36, url: REC });
          await db.database
            .update(schema.users)
            // A last-text locale is not the language: VIL-572.
            .set({ locale: 'zh', proactiveLanguage: stored })
            .where(eq(schema.users.id, seeded.parentUserId));
          await db.database
            .update(schema.families)
            .set({ primaryLanguage: family })
            .where(eq(schema.families.id, seeded.familyId));
          const outcomeWriter = echoOutcomeWriter();
          const result = await runAuthorizedSignup(
            db.database,
            await yes(seeded, await inboundYes(seeded, false)),
            {
              browserUseSignup: { run: vi.fn(async () => CHECKOUT) },
              outcomeWriter,
            },
          );
          // No saved login: the fixed words follow the same language choice.
          return /connectez-vous/.test(result.reply ?? '') ? 'fr' : 'en';
        };
        expect(await languageFor('fr', 'en')).toBe('fr');
        expect(await languageFor('en-CA', 'fr')).toBe('en');
        expect(await languageFor(null, 'fr')).toBe('fr');
      });
    });

    describe('a provider that has a connector (VIL-825)', () => {
      const BOOKING = 'https://book.example-swim.test/lessons';

      async function book(hardening: string, answer: ConnectorBookingResult, url = BOOKING) {
        vi.stubEnv('MAX_ENTITLEMENTS_ENABLED', 'true');
        vi.stubEnv('BROWSER_USE_SIGNUP_HARDENING_ENABLED', hardening);
        const seeded = await familyWithOffer({ ageMonths: 36, url });
        await db.database
          .update(schema.users)
          .set({ timezone: 'America/Toronto' })
          .where(eq(schema.users.id, seeded.parentUserId));
        const host = new URL(url).hostname;
        await storeProviderSession(db.database, {
          familyId: seeded.familyId,
          parentUserId: seeded.parentUserId,
          providerHost: host,
          storageState: { cookies: [{ name: 'SID', value: 'c', domain: `.${host}` }] },
          capturedAt: new Date(NOW.getTime() - 60 * 60 * 1000),
        });
        const { browser, calls } = browserFor(SAFE);
        const run = vi.fn(async () => CHECKOUT);
        const connector = vi.fn(async () => answer);
        const result = await runAuthorizedSignup(db.database, await yes(seeded), {
          browser,
          browserUseSignup: { run },
          connectors: [
            {
              id: 'example-swim-api',
              matches: ({ hostname }) => hostname === 'book.example-swim.test',
              book: connector,
            },
          ],
        });
        const [offer] = await db.database
          .select({ status: schema.authorizedSignupOffers.status })
          .from(schema.authorizedSignupOffers)
          .where(eq(schema.authorizedSignupOffers.familyId, seeded.familyId));
        const seasons = await db.database
          .select({ attempted: schema.familySignupHelpSeasons.attempted })
          .from(schema.familySignupHelpSeasons)
          .where(eq(schema.familySignupHelpSeasons.familyId, seeded.familyId));
        return {
          outcome: result.outcome,
          said: /confirmed=true/.test(result.reply ?? ''),
          connector: connector.mock.calls.length,
          browserUse: run.mock.calls.length,
          opened: calls.opened,
          offer: offer?.status,
          seasons,
          steps: (await audits(seeded.familyId)).match(/"step":"\w+"/g),
        };
      }

      it('on: the connector is asked and no browser runs, and its yes is not a registration', async () => {
        expect(await book('true', { ok: true })).toEqual({
          outcome: 'unconfirmed',
          said: false,
          connector: 1,
          browserUse: 0,
          opened: 0,
          offer: 'handed_back',
          seasons: [],
          steps: expect.not.arrayContaining(['"step":"completed"']),
        });
      });

      it('on: what the connector refuses is handed back, with no browser', async () => {
        expect(await book('true', { ok: false, reason: 'price_change' })).toMatchObject({
          outcome: 'price_change',
          connector: 1,
          browserUse: 0,
          opened: 0,
          offer: 'handed_back',
          seasons: [],
        });
      });

      it('on: with no connector for the site, Browser Use runs as it does', async () => {
        expect(await book('true', { ok: true }, ACTIVENET)).toMatchObject({
          outcome: 'reached_checkout',
          connector: 0,
          browserUse: 1,
        });
      });

      it.each(['', 'false', 'TRUE', '1'])(
        'off (%j): Browser Use runs first, as it did',
        async (hardening) => {
          expect(await book(hardening, { ok: true })).toMatchObject({
            outcome: 'reached_checkout',
            connector: 0,
            browserUse: 1,
          });
        },
      );
    });

    describe('the month cap on registrations (VIL-870)', () => {
      const OPS_WEBHOOK = 'https://hooks.slack.test/ops-fixture';
      let posted: string[];

      beforeEach(() => {
        vi.stubEnv(REGISTRATION_MONTHLY_SPEND_CAP_ENABLED_ENV, 'true');
        posted = [];
        vi.stubEnv('VERCEL_ENV', 'production');
        vi.stubEnv('OPS_SLACK_WEBHOOK_URL', OPS_WEBHOOK);
        vi.stubGlobal('fetch', async (url: string, init?: { body?: string }) => {
          if (url === OPS_WEBHOOK) posted.push(JSON.parse(init?.body ?? '{}').text);
          return new Response('ok', { status: 200 });
        });
        vi.spyOn(console, 'error').mockImplementation(() => {});
      });
      afterEach(() => {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
      });

      /** What the month's other runs cost or hold, as a probe's row in the month ledger. */
      const spentThisMonth = (usd: string) =>
        db.exec(
          `insert into browser_use_spend (kind, cost_usd, reserved_at) values ('probe', ${usd}, '${NOW.toISOString()}')`,
        );
      const offerOf = async (familyId: string) => {
        const [offer] = await db.database
          .select({ id: schema.authorizedSignupOffers.id })
          .from(schema.authorizedSignupOffers)
          .where(eq(schema.authorizedSignupOffers.familyId, familyId));
        return offer?.id as string;
      };

      it('a run the month has no room for is handed back with the link and the step left, and #ops hears once', async () => {
        // A one-shot run holds 5: 96 leaves it no room.
        await spentThisMonth('96');
        const run = vi.fn(async () => CHECKOUT);
        for (let parent = 0; parent < 2; parent += 1) {
          const seeded = await familyWithOffer({ ageMonths: 36, url: ACTIVENET });
          await withProviderSession(seeded);
          const outcomeWriter = echoOutcomeWriter();
          const result = await runAuthorizedSignup(db.database, await yes(seeded), {
            browserUseSignup: { run },
            outcomeWriter,
          });
          expect(result.browserUse?.detail).toBe('spend_reserve_reached');
          expect(outcomeWriter.facts).toHaveLength(0);
          expect(result).toMatchObject({ outcome: 'error' });
          expect(result.reply).toContain(ACTIVENET);
          expect(result.reply).toMatch(/complete the registration yourself/);
        }
        expect(run).not.toHaveBeenCalled();
        expect(posted).toEqual(['Hale: ops page. site registration_spend_month_full. count 96.']);
      });

      it.each([
        ['lit', 'true'],
        ['off', ''],
      ])(
        'a hand-back at the cap is sent in fixed words even when the model writes nothing; %s, #ops hears whose',
        async (_name, flag) => {
          vi.stubEnv(REGISTRATION_MONTHLY_SPEND_CAP_ENABLED_ENV, flag);
          const seeded = await familyWithOffer({ ageMonths: 36, url: ACTIVENET });
          await withProviderSession(seeded);
          if (flag) await spentThisMonth('96');
          else await setSpentUsd(seeded.familyId, '20.500000');
          const result = await runAuthorizedSignup(db.database, await yes(seeded), {
            browserUseSignup: { run: vi.fn(async () => CHECKOUT) },
            outcomeWriter: { write: async () => null },
          });
          expect(result.reply).toContain(ACTIVENET);
          expect(result.unsent).toBeUndefined();
          expect(result.browserUse?.detail).toBe('spend_reserve_reached');
          expect(posted.filter((text) => text.includes('registration_text_unwritten'))).toEqual([]);
        },
      );

      it('an engine that is not configured still answers with the link and the step left', async () => {
        const seeded = await familyWithOffer({ ageMonths: 36, url: ACTIVENET });
        await withProviderSession(seeded);
        const result = await runAuthorizedSignup(db.database, await yes(seeded), {
          browserUseSignup: null,
          outcomeWriter: { write: async () => null },
        });
        // Engine not configured: fixed words go out, so nothing is unwritten.
        expect(result.reply).toContain(ACTIVENET);
        expect(result.unsent).toBeUndefined();
        expect(result.browserUse?.detail).toBe('not_configured');
        expect(posted.filter((text) => text.includes('registration_text_unwritten'))).toEqual([]);
      });

      it('an ending the engine could not start sends the link and the step left, with no fixed apology', async () => {
        const seeded = await familyWithOffer({ ageMonths: 36, url: ACTIVENET });
        await withProviderSession(seeded);
        const result = await runAuthorizedSignup(db.database, await yes(seeded), {
          browserUseSignup: null,
          outcomeWriter: { write: async () => null },
        });
        expect(result.reply).toContain(ACTIVENET);
        expect(result.reply).toMatch(/complete the registration yourself/);
        expect(result.reply).not.toMatch(/sorry/i);
        expect(result).toMatchObject({ deliverOnThread: true });
        expect(posted.filter((text) => text.includes('registration_text_unwritten'))).toEqual([]);
      });

      it('a live view handed to the parent holds its allowance with its session, read later', async () => {
        const seeded = await familyWithOffer({ ageMonths: 36, url: ACTIVENET });
        await withProviderSession(seeded);
        const result = await runAuthorizedSignup(db.database, await yes(seeded), {
          browserUseSignup: { run: vi.fn(async () => CHECKOUT) },
        });
        expect(result.outcome).toBe('reached_checkout');
        const ledger = await db.database
          .select({
            offerId: schema.browserUseSpend.offerId,
            costUsd: schema.browserUseSpend.costUsd,
            sessionId: schema.browserUseSpend.sessionId,
            endedAt: schema.browserUseSpend.endedAt,
            settledAt: schema.browserUseSpend.settledAt,
          })
          .from(schema.browserUseSpend);
        expect(ledger).toEqual([
          {
            offerId: await offerOf(seeded.familyId),
            costUsd: BROWSER_USE_RUN_ALLOWANCE_USD.toFixed(6),
            sessionId: CHECKOUT.sessionId,
            endedAt: NOW,
            settledAt: null,
          },
        ]);
      });

      it('does not say it is filling the form when Browser Use finds the class full', async () => {
        const seeded = await familyWithOffer({ ageMonths: 36, url: ACTIVENET });
        await withProviderSession(seeded);
        const order: string[] = [];
        const run = vi.fn(async () => {
          order.push('run');
          return {
            ...CHECKOUT,
            outcome: 'sold_out' as const,
            liveViewUrl: null,
            checkoutUrl: null,
            seatsOpen: 0,
            cartTotalCents: null,
            holdExpiresAt: null,
          };
        });
        const result = await runAuthorizedSignup(db.database, await yes(seeded), {
          browserUseSignup: { run },
          approvalAsk: {
            write: async (facts) => {
              order.push(facts.moment);
              return { bubbles: ["I'm filling in the form for Ada now."], attachLink: false };
            },
          },
          announce: async () => {
            order.push('announce');
          },
        });
        expect(run).toHaveBeenCalledTimes(1);
        expect(result.outcome).toBe('sold_out');
        expect(order).toEqual(['run']);
      });

      it('says it is filling the form only after Browser Use finds an open seat', async () => {
        const seeded = await familyWithOffer({ ageMonths: 36, url: ACTIVENET });
        await withProviderSession(seeded);
        const order: string[] = [];
        const run = vi.fn(async () => {
          order.push('run');
          return CHECKOUT;
        });
        const result = await runAuthorizedSignup(db.database, await yes(seeded), {
          browserUseSignup: { run },
          approvalAsk: {
            write: async (facts) => {
              order.push(facts.moment);
              expect(facts.runId).toBe('run-fixture');
              return { bubbles: ["I'm filling in the form for Ada now."], attachLink: false };
            },
          },
          announce: async (bubbles) => {
            order.push('announce');
            expect(bubbles.join('\n')).toContain('run-fixture');
          },
        });
        expect(result.outcome).toBe('reached_checkout');
        expect(order).toEqual(['run', 'starting', 'announce']);
      });

      it('does not announce a start when Browser Use returns no run id', async () => {
        const seeded = await familyWithOffer({ ageMonths: 36, url: ACTIVENET });
        await withProviderSession(seeded);
        const order: string[] = [];
        const run = vi.fn(async () => {
          order.push('run');
          return { ...CHECKOUT, runId: null };
        });
        await runAuthorizedSignup(db.database, await yes(seeded), {
          browserUseSignup: { run },
          approvalAsk: {
            write: async (facts) => {
              order.push(facts.moment);
              return { bubbles: ["I'm filling in the form for Ada now."], attachLink: false };
            },
          },
          announce: async () => {
            order.push('announce');
          },
        });
        expect(order).toEqual(['run']);
      });
    });
  });
});
