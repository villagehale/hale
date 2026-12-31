import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import { PROVIDER_CREDENTIALS_ENABLED_ENV } from './credentials/flag';
import { PROVIDER_CREDENTIALS_MASTER_KEY_ENV } from './credentials/kms';
import { saveProviderCredentials } from './credentials/store';
import { AUTHORIZED_SIGNUP_ENABLED_ENV } from './flag';
import type { SignupLoginSaveReader } from './login-save-reader';
import { REGISTRATION_PLAN_RUN_ENABLED_ENV } from './plan/flag';
import type { PlanPrepFacts, PlanPrepWriter } from './plan/prep';
import type { PlanReader, PlanReading } from './plan/reader';
import { runAuthorizedSignup } from './run';
import { sentSignupText } from './sent-text.fixture';
import { askStamp, recordSignupOffer } from './store';
import { echoOutcomeWriter, stubConsentReader } from './test-models';
import type { SignupBrowser, SignupPage } from './types';

// Invented hosts and details only. The login-save read and the notice writer are
// model calls; tests inject the reading and the line. What is tested is whether a
// pending offer mints a login_ask link, and whether a later yes still moves the offer.

const NOW = new Date('2026-11-30T20:00:00.000Z');
const OPENS = new Date('2026-12-01T12:00:00.000Z');
const URL = 'https://register.example-rec.test/Clients/BookMe4LandingPages/CoursesLandingPage';
const HOST = 'register.example-rec.test';
const LOGIN_URL = /^https:\/\/app\.villagehale\.com\/l\/[0-9A-Za-z]{10}$/;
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
const APPROVE: PlanReading = {
  verdict: 'approve',
  choiceIds: ['sat-0900'],
  maxPriceCents: 9800,
  waiverAccepted: true,
  named: null,
};

let db: TestDb;

beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db.close();
});
beforeEach(() => {
  vi.stubEnv(AUTHORIZED_SIGNUP_ENABLED_ENV, 'on');
  vi.stubEnv(PROVIDER_CREDENTIALS_ENABLED_ENV, 'true');
  vi.stubEnv(PROVIDER_CREDENTIALS_MASTER_KEY_ENV, Buffer.alloc(32, 9).toString('base64'));
  vi.stubEnv(REGISTRATION_PLAN_RUN_ENABLED_ENV, 'true');
  vi.stubEnv('BROWSER_USE_SIGNUP_ENABLED', '');
  vi.stubEnv('SIGNUP_PENDING_TURN_RECOVERY_ENABLED', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

function saveReader(save: boolean): SignupLoginSaveReader {
  return { read: vi.fn(async () => ({ save })) };
}

function loginWriter(facts: PlanPrepFacts[] = []): PlanPrepWriter {
  return {
    write: vi.fn(async (input: PlanPrepFacts) => {
      facts.push(input);
      return {
        bubbles: ['login line for save'],
        card: { title: 'Login', description: null },
      };
    }),
  };
}

function planReader(reading: PlanReading | null): PlanReader {
  return { read: vi.fn(async () => reading) };
}

async function inbound(
  f: { familyId: string; parentUserId: string },
  body: string,
  inGroup = false,
) {
  const [row] = await db.database
    .insert(schema.channelMessages)
    .values({
      familyId: f.familyId,
      parentUserId: f.parentUserId,
      channel: 'imessage',
      direction: 'in',
      category: 'reply',
      status: 'delivered',
      body,
      inGroup,
      sentAt: NOW,
    })
    .returning({ id: schema.channelMessages.id });
  if (!row) throw new Error('inbound: no row');
  return row.id;
}

async function family(options: { plan?: boolean; alreadyOpen?: boolean } = {}) {
  const seeded = await seedFamily(db.database);
  const childId = await seedChild(db.database, seeded.familyId, 'Ada', 40, undefined, NOW);
  const offer = await recordSignupOffer(db.database, {
    familyId: seeded.familyId,
    childId,
    parentUserId: seeded.parentUserId,
    activityKey: 'swim-preschool',
    activityLabel: 'Preschool Swim',
    registrationUrl: URL,
    sessions: SESSIONS,
    approvedPriceCents: 9800,
    planOpensAt: options.alreadyOpen ? NOW : options.plan === false ? null : OPENS,
    planAlreadyOpen: options.alreadyOpen === true,
    now: new Date(NOW.getTime() - 60 * 60_000),
  });
  if (!offer.ok) throw new Error(offer.reason);
  const keep = await askStamp(db.database, {
    familyId: seeded.familyId,
    parentUserId: seeded.parentUserId,
    offerIds: [offer.id],
  })();
  await keep(await sentSignupText(db.database, seeded));
  return { ...seeded, childId, offerId: offer.id };
}

async function offerRow(offerId: string) {
  const [row] = await db.database
    .select()
    .from(schema.authorizedSignupOffers)
    .where(eq(schema.authorizedSignupOffers.id, offerId));
  if (!row) throw new Error('no offer');
  return row;
}

async function loginLinks(offerId: string) {
  return db.database
    .select({
      purpose: schema.providerLoginLinks.purpose,
      offerId: schema.providerLoginLinks.offerId,
    })
    .from(schema.providerLoginLinks)
    .where(eq(schema.providerLoginLinks.offerId, offerId));
}

async function noticeKinds(offerId: string) {
  const rows = await db.database
    .select({ kind: schema.providerLoginNotices.kind })
    .from(schema.providerLoginNotices)
    .where(eq(schema.providerLoginNotices.offerId, offerId));
  return rows.map((row) => row.kind);
}

function browserFor() {
  const calls = { opened: 0, submitted: 0 };
  const browser: SignupBrowser = {
    async open(): Promise<SignupPage> {
      calls.opened += 1;
      let submitted = false;
      return {
        async snapshot() {
          return {
            href: URL,
            captcha: false,
            confirmed: submitted,
            priceCents: [9800],
            formText: '',
            waitingRoom: false,
            controls: [],
          };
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

describe('saving a login before yes', () => {
  it('mints a login_ask link for an update-login ask and leaves the plan offer pending', async () => {
    const f = await family();
    const body = 'Can you update my saved login for that site before we start?';
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        body,
        inboundChannelMessageId: await inbound(f, body),
        existingThread: true,
        now: NOW,
      },
      {
        planReader: planReader({ verdict: 'unrelated' }),
        loginSaveReader: saveReader(true),
        loginSaveWriter: loginWriter(),
      },
    );

    expect(result.claimed).toBe(true);
    expect(result.outcome).toBe('login_save');
    expect(result.replies?.[0]).toBe('login line for save');
    expect(result.replies?.[1]).toMatch(LOGIN_URL);
    expect((await offerRow(f.offerId)).status).toBe('pending');
    const links = await loginLinks(f.offerId);
    expect(links).toHaveLength(1);
    expect(links[0]?.purpose).toMatchObject({ kind: 'login_ask' });
    expect(await noticeKinds(f.offerId)).toEqual(['login_save']);
    const consents = await db.database
      .select()
      .from(schema.authorizedSignupConsents)
      .where(eq(schema.authorizedSignupConsents.familyId, f.familyId));
    expect(consents).toEqual([]);
  });

  it('mints a login link when the plan reader would have claimed the turn as unclear', async () => {
    vi.stubEnv('SIGNUP_PENDING_TURN_RECOVERY_ENABLED', 'true');
    const f = await family();
    const body =
      "Can you send me the secure link to save my City of Toronto ActiveNet login first? I'll sign in there before giving you the go-ahead to register Ada.";
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        body,
        inboundChannelMessageId: await inbound(f, body),
        existingThread: true,
        now: NOW,
      },
      {
        planReader: planReader({
          verdict: 'unclear',
          question: 'Do you want Hale to register Ada?',
          named: null,
        }),
        planWriter: { write: vi.fn(async () => 'clarify for unclear') },
        loginSaveReader: saveReader(true),
        loginSaveWriter: loginWriter(),
      },
    );
    expect(result).toMatchObject({ claimed: true, outcome: 'login_save' });
    expect(result.replies?.[0]).toBe('login line for save');
    expect(result.replies?.[1]).toMatch(LOGIN_URL);
    expect((await offerRow(f.offerId)).status).toBe('pending');
    expect(await loginLinks(f.offerId)).toHaveLength(1);
  });

  it('leaves an unclear login-save ask on the plan reader while the recovery flag is off', async () => {
    vi.stubEnv('SIGNUP_PENDING_TURN_RECOVERY_ENABLED', '');
    const f = await family();
    const body =
      "Can you send me the secure link to save my City of Toronto ActiveNet login first? I'll sign in there before giving you the go-ahead to register Ada.";
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        body,
        inboundChannelMessageId: await inbound(f, body),
        existingThread: true,
        now: NOW,
      },
      {
        planReader: planReader({
          verdict: 'unclear',
          question: 'Do you want Hale to register Ada?',
          named: null,
        }),
        planWriter: { write: vi.fn(async () => 'clarify for unclear') },
        loginSaveReader: saveReader(true),
        loginSaveWriter: loginWriter(),
      },
    );
    expect(result).toMatchObject({ claimed: true, outcome: 'plan_clarify' });
    expect(await loginLinks(f.offerId)).toEqual([]);
  });

  it('still mints when the plan reader cannot read the turn', async () => {
    const f = await family();
    const body = 'Please save the login I already have for that site.';
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        body,
        inboundChannelMessageId: await inbound(f, body),
        existingThread: true,
        now: NOW,
      },
      {
        planReader: planReader(null),
        loginSaveReader: saveReader(true),
        loginSaveWriter: loginWriter(),
      },
    );
    expect(result).toMatchObject({ claimed: true, outcome: 'login_save' });
    expect((await offerRow(f.offerId)).status).toBe('pending');
    expect(await loginLinks(f.offerId)).toHaveLength(1);
  });

  it('lets a later real yes approve the plan and keeps the offer pending until then', async () => {
    const f = await family();
    const saveBody = 'Can you update my saved login for that site before we start?';
    await runAuthorizedSignup(
      db.database,
      {
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        body: saveBody,
        inboundChannelMessageId: await inbound(f, saveBody),
        existingThread: true,
        now: NOW,
      },
      {
        planReader: planReader({ verdict: 'unrelated' }),
        loginSaveReader: saveReader(true),
        loginSaveWriter: loginWriter(),
      },
    );
    expect((await offerRow(f.offerId)).status).toBe('pending');

    const yes = 'yes, Saturday, up to $98, tick the waiver';
    const approved = await runAuthorizedSignup(
      db.database,
      {
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        body: yes,
        inboundChannelMessageId: await inbound(f, yes),
        existingThread: true,
        now: NOW,
      },
      {
        planReader: planReader(APPROVE),
        planWriter: { write: vi.fn(async () => 'reply for approved') },
        loginSaveReader: saveReader(true),
        loginSaveWriter: loginWriter(),
      },
    );
    expect(approved).toMatchObject({ claimed: true, outcome: 'plan_approved' });
    expect((await offerRow(f.offerId)).status).toBe('planned');
  });

  it('lets a later real yes start a one-shot run after the login was saved', async () => {
    vi.stubEnv(REGISTRATION_PLAN_RUN_ENABLED_ENV, '');
    const f = await family({ plan: false });
    const saveBody = 'I already have a login there, can you save it first?';
    await runAuthorizedSignup(
      db.database,
      {
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        body: saveBody,
        inboundChannelMessageId: await inbound(f, saveBody),
        existingThread: true,
        now: NOW,
      },
      {
        consentReader: stubConsentReader(() => ({ verdict: 'unrelated' })),
        loginSaveReader: saveReader(true),
        loginSaveWriter: loginWriter(),
      },
    );
    expect((await offerRow(f.offerId)).status).toBe('pending');
    expect(
      (
        await saveProviderCredentials(db.database, {
          familyId: f.familyId,
          parentUserId: f.parentUserId,
          providerHost: HOST,
          username: 'parent-login',
          password: 'fixture-pass',
          now: NOW,
        })
      ).ok,
    ).toBe(true);

    const { browser, calls } = browserFor();
    const yes = 'yes, sign Ada up';
    const started = await runAuthorizedSignup(
      db.database,
      {
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        body: yes,
        inboundChannelMessageId: await inbound(f, yes),
        existingThread: true,
        now: NOW,
      },
      {
        browser,
        consentReader: stubConsentReader(() => ({ verdict: 'consent', sessionId: 'sat-0900' })),
        outcomeWriter: echoOutcomeWriter(),
        loginSaveReader: saveReader(true),
        loginSaveWriter: loginWriter(),
      },
    );
    expect(started.claimed).toBe(true);
    expect(calls.opened).toBe(1);
    expect((await offerRow(f.offerId)).status).not.toBe('pending');
  });

  it('leaves a plain yes, a no, and an unrelated text unchanged', async () => {
    const yesFamily = await family();
    const yes = await runAuthorizedSignup(
      db.database,
      {
        familyId: yesFamily.familyId,
        parentUserId: yesFamily.parentUserId,
        body: 'yes',
        inboundChannelMessageId: await inbound(yesFamily, 'yes'),
        existingThread: true,
        now: NOW,
      },
      {
        planReader: planReader(APPROVE),
        planWriter: { write: vi.fn(async () => 'reply for approved') },
        loginSaveReader: saveReader(true),
        loginSaveWriter: loginWriter(),
      },
    );
    expect(yes).toMatchObject({ claimed: true, outcome: 'plan_approved' });
    expect(await loginLinks(yesFamily.offerId)).toEqual([]);

    const bothFamily = await family();
    const both = 'yes, and save my login';
    const bothYes = await runAuthorizedSignup(
      db.database,
      {
        familyId: bothFamily.familyId,
        parentUserId: bothFamily.parentUserId,
        body: both,
        inboundChannelMessageId: await inbound(bothFamily, both),
        existingThread: true,
        now: NOW,
      },
      {
        planReader: planReader(APPROVE),
        planWriter: { write: vi.fn(async () => 'reply for approved') },
        loginSaveReader: saveReader(true),
        loginSaveWriter: loginWriter(),
      },
    );
    expect(bothYes).toMatchObject({ claimed: true, outcome: 'plan_approved' });
    expect(await loginLinks(bothFamily.offerId)).toEqual([]);

    const noFamily = await family();
    const no = await runAuthorizedSignup(
      db.database,
      {
        familyId: noFamily.familyId,
        parentUserId: noFamily.parentUserId,
        body: 'no thanks',
        inboundChannelMessageId: await inbound(noFamily, 'no thanks'),
        existingThread: true,
        now: NOW,
      },
      {
        planReader: planReader({ verdict: 'take_back', named: null }),
        planWriter: { write: vi.fn(async () => 'reply for take_back') },
        loginSaveReader: saveReader(true),
        loginSaveWriter: loginWriter(),
      },
    );
    expect(no.claimed).toBe(true);
    expect(await loginLinks(noFamily.offerId)).toEqual([]);

    const other = await family();
    const unrelated = await runAuthorizedSignup(
      db.database,
      {
        familyId: other.familyId,
        parentUserId: other.parentUserId,
        body: 'what time is pickup',
        inboundChannelMessageId: await inbound(other, 'what time is pickup'),
        existingThread: true,
        now: NOW,
      },
      {
        planReader: planReader({ verdict: 'unrelated' }),
        loginSaveReader: saveReader(false),
        loginSaveWriter: loginWriter(),
      },
    );
    expect(unrelated).toMatchObject({ claimed: false, outcome: 'not_claimed' });
    expect(await loginLinks(other.offerId)).toEqual([]);
    expect((await offerRow(other.offerId)).status).toBe('pending');
  });

  it('mints nothing with no pending offer, in a group, or with the credentials flag off', async () => {
    const bare = await seedFamily(db.database);
    const none = await runAuthorizedSignup(
      db.database,
      {
        familyId: bare.familyId,
        parentUserId: bare.parentUserId,
        body: 'save my login',
        inboundChannelMessageId: await inbound(bare, 'save my login'),
        existingThread: true,
        now: NOW,
      },
      {
        planReader: planReader({ verdict: 'unrelated' }),
        loginSaveReader: saveReader(true),
        loginSaveWriter: loginWriter(),
      },
    );
    expect(none.claimed).toBe(false);
    const bareLinks = await db.database
      .select()
      .from(schema.providerLoginLinks)
      .where(eq(schema.providerLoginLinks.familyId, bare.familyId));
    expect(bareLinks).toEqual([]);

    const grouped = await family();
    const group = await runAuthorizedSignup(
      db.database,
      {
        familyId: grouped.familyId,
        parentUserId: grouped.parentUserId,
        body: 'save my login',
        inboundChannelMessageId: await inbound(grouped, 'save my login', true),
        existingThread: true,
        now: NOW,
      },
      {
        planReader: planReader({ verdict: 'unrelated' }),
        takeBackReader: planReader({ verdict: 'unrelated' }),
        loginSaveReader: saveReader(true),
        loginSaveWriter: loginWriter(),
      },
    );
    expect(group.claimed).toBe(false);
    expect(await loginLinks(grouped.offerId)).toEqual([]);

    vi.stubEnv(PROVIDER_CREDENTIALS_ENABLED_ENV, '');
    const flagged = await family();
    const off = await runAuthorizedSignup(
      db.database,
      {
        familyId: flagged.familyId,
        parentUserId: flagged.parentUserId,
        body: 'save my login',
        inboundChannelMessageId: await inbound(flagged, 'save my login'),
        existingThread: true,
        now: NOW,
      },
      {
        planReader: planReader({ verdict: 'unrelated' }),
        loginSaveReader: saveReader(true),
        loginSaveWriter: loginWriter(),
      },
    );
    expect(off).toMatchObject({ claimed: false, outcome: 'not_claimed' });
    expect(await loginLinks(flagged.offerId)).toEqual([]);
  });

  it('gives the writer no opening time when registration is already open', async () => {
    const f = await family({ alreadyOpen: true });
    const facts: PlanPrepFacts[] = [];
    const body = 'Can you save my existing login for that site before we start?';
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        body,
        inboundChannelMessageId: await inbound(f, body),
        existingThread: true,
        now: NOW,
      },
      {
        planReader: planReader({ verdict: 'unrelated' }),
        loginSaveReader: saveReader(true),
        loginSaveWriter: loginWriter(facts),
      },
    );
    expect(result).toMatchObject({ claimed: true, outcome: 'login_save' });
    expect(facts).toHaveLength(1);
    expect(facts[0]?.opensAt).toBeNull();
    expect(facts[0]?.loginCard?.opensAt).toBeNull();
  });

  it('still gives the writer a real future opening', async () => {
    const f = await family();
    const facts: PlanPrepFacts[] = [];
    const body = 'Can you save my existing login for that site before we start?';
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        body,
        inboundChannelMessageId: await inbound(f, body),
        existingThread: true,
        now: NOW,
      },
      {
        planReader: planReader({ verdict: 'unrelated' }),
        loginSaveReader: saveReader(true),
        loginSaveWriter: loginWriter(facts),
      },
    );
    expect(result).toMatchObject({ claimed: true, outcome: 'login_save' });
    expect(facts).toHaveLength(1);
    expect(facts[0]?.opensAt?.local).toBeTruthy();
    expect(facts[0]?.opensAt?.timeZone).toBeTruthy();
  });
});
