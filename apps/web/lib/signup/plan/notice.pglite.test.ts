import { schema } from '@hale/db';
import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelTransport } from '~/lib/channel/intake/transport';
import { BUBBLE_GAP_MS } from '~/lib/channel/linq/bubble-gap';
import { LinqSendError } from '~/lib/channel/linq/transport';
import { gateParentText } from '~/lib/channel/parent-text-send-gate';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import { REGISTRATION_MONTHLY_SPEND_CAP_ENABLED_ENV } from '../browser-use/flag';
import { lookupLoginLink } from '../login-link/store';
import { PAYMENT_HANDOFF_ENABLED_ENV } from '../payment-handoff/flag';
import { loadLastAsked, recordSignupOffer } from '../store';
import { REGISTRATION_ASSISTED_RUN_ENABLED_ENV } from './flag';
import {
  PLAN_NOTICE_TEMPLATE,
  PLAN_PREP_TEMPLATE,
  createPlanNotifier,
  createPlanPrepDeliver,
} from './notice';
import { runDueSignupPlanPrep } from './prep';
import type { PlanOutcomeNotice } from './run';
import { approveSignupPlan } from './store';
import type { PlanReplyFacts, PlanReplyWriter } from './writer';

// Invented hosts and details only. The text itself is a model call with its own recorded
// eval (signup-plan-reply); here the writer is a stipulated answer, and what is tested is
// who gets the text, what it carries and what is kept.
const NOW = new Date('2026-12-01T12:06:00.000Z');
const OPENS = new Date('2026-12-01T12:00:00.000Z');
const URL = 'https://register.example-rec.test/Clients/BookMe4LandingPages/CoursesLandingPage';
const TOKEN = 'fixture-live-view-token';
const LIVE = `https://live.browser-use.com/s/${TOKEN}`;
const SESSIONS = [
  {
    id: 'sat-0900',
    label: 'Preschool Swim Sat 9:00',
    startsAt: '2027-01-09T14:00:00.000Z',
    endsAt: '2027-01-09T14:45:00.000Z',
    full: false,
    priceCents: 9800,
  },
  {
    id: 'sun-1000',
    label: 'Preschool Swim Sun 10:00',
    startsAt: '2027-01-10T15:00:00.000Z',
    endsAt: '2027-01-10T15:45:00.000Z',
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
  vi.stubEnv('PAYMENT_HANDOFF_ENABLED', '');
  vi.stubEnv('SIGNUP_PLAN_NOTICE_PER_ATTEMPT_ENABLED', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

async function plannedFamily(options: { enrolled?: boolean; url?: string } = {}) {
  const seeded = await seedFamily(db.database);
  seq += 1;
  const phone = `+1202555${String(150 + seq).padStart(4, '0')}`;
  if (options.enrolled !== false) {
    await db.database.insert(schema.parentChannels).values({
      userId: seeded.parentUserId,
      familyId: seeded.familyId,
      kind: 'sms',
      phoneE164Encrypted: encryptString(phone),
      phoneE164Hash: phoneBlindIndex(phone),
      verifiedAt: new Date(NOW.getTime() - 30 * 24 * 60 * 60_000),
    });
  }
  const childId = await seedChild(db.database, seeded.familyId, 'Ada', 40, undefined, NOW);
  const offer = await recordSignupOffer(db.database, {
    familyId: seeded.familyId,
    childId,
    parentUserId: seeded.parentUserId,
    activityKey: 'swim-preschool',
    registrationUrl: options.url ?? URL,
    sessions: SESSIONS,
    approvedPriceCents: null,
    planOpensAt: OPENS,
    now: new Date(NOW.getTime() - 24 * 60 * 60_000),
  });
  if (!offer.ok) throw new Error(offer.reason);
  const approved = await approveSignupPlan(db.database, {
    offerId: offer.id,
    familyId: seeded.familyId,
    parentUserId: seeded.parentUserId,
    messageId: `msg-notice-${seq}`,
    choiceIds: ['sun-1000', 'sat-0900'],
    maxPriceCents: 10000,
    opensAt: OPENS,
    waiverAccepted: true,
    now: new Date(NOW.getTime() - 20 * 60 * 60_000),
  });
  expect(approved).toEqual({ ok: true });
  return { ...seeded, phone, offerId: offer.id };
}

function notice(
  f: { familyId: string; parentUserId: string; offerId: string },
  over: Partial<PlanOutcomeNotice> = {},
): PlanOutcomeNotice {
  return {
    offerId: f.offerId,
    familyId: f.familyId,
    parentUserId: f.parentUserId,
    outcome: 'needs_human',
    detail: 'security_code',
    choiceIndex: 0,
    cartTotalCents: 9800,
    amountChargedCents: null,
    charged: 'nothing',
    confirmationNumber: null,
    liveViewUrl: LIVE,
    holdExpiresAt: new Date(NOW.getTime() + 9 * 60_000),
    ...over,
  };
}

function rig(text: string | null = 'Sunday is in your cart, finish in the open browser.') {
  const facts: PlanReplyFacts[] = [];
  const sent: { to: string; body: string }[] = [];
  const writer: PlanReplyWriter = {
    write: vi.fn(async (input: PlanReplyFacts) => {
      facts.push(input);
      return text;
    }),
  };
  const transport: ChannelTransport = {
    send: vi.fn(async (input: { to: string; body: string }) => {
      sent.push({ to: input.to, body: input.body });
      return { providerMessageId: `prov-${sent.length}` };
    }),
  } as unknown as ChannelTransport;
  const notify = createPlanNotifier(db.database, { writer, transport, now: () => NOW });
  return { notify, facts, sent, writer, transport };
}

/** The ask whose text reached the parent last, as the walk reads it. */
async function lastAsked(f: { familyId: string; parentUserId: string }) {
  const last = await loadLastAsked(db.database, f);
  return last.status === 'asked' ? last.offerId : null;
}

/** Where the offer's last delivered text stands in the order texts reached the parent. */
async function askedSeq(offerId: string) {
  const [row] = await db.database
    .select({ seq: schema.authorizedSignupOffers.lastAskedSeq })
    .from(schema.authorizedSignupOffers)
    .where(eq(schema.authorizedSignupOffers.id, offerId));
  return row?.seq ?? null;
}

async function storedThread(familyId: string) {
  const rows = await db.database
    .select({ content: schema.messages.content })
    .from(schema.messages)
    .innerJoin(schema.conversations, eq(schema.conversations.id, schema.messages.conversationId))
    .where(eq(schema.conversations.familyId, familyId));
  return rows.map((row) => row.content);
}

describe('a plan handed back at the month cap (VIL-870)', () => {
  const OPS_WEBHOOK = 'https://hooks.slack.test/ops-fixture';
  let posted: string[];
  beforeEach(() => {
    posted = [];
    vi.stubEnv('VERCEL_ENV', 'production');
    vi.stubEnv('OPS_SLACK_WEBHOOK_URL', OPS_WEBHOOK);
    vi.stubGlobal('fetch', async (url: string, init?: { body?: string }) => {
      if (url === OPS_WEBHOOK) posted.push(JSON.parse(init?.body ?? '{}').text);
      return new Response('ok', { status: 200 });
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    // The notifier's own page. Hardened (VIL-825 PR 8), the run pages a failed text instead.
    vi.stubEnv('BROWSER_USE_SIGNUP_HARDENING_ENABLED', '');
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  const atCap = {
    outcome: 'error' as const,
    detail: 'spend_reserve_reached' as const,
    choiceIndex: null,
    cartTotalCents: null,
    liveViewUrl: null,
    holdExpiresAt: null,
  };

  it.each([
    ['lit', 'true'],
    ['off', ''],
  ])('a notice the model could not write sends nothing; %s, the run pages', async (_n, flag) => {
    vi.stubEnv(REGISTRATION_MONTHLY_SPEND_CAP_ENABLED_ENV, flag);
    const f = await plannedFamily();
    const { notify, sent } = rig(null);
    expect(await notify(notice(f, atCap))).toBe('failed');
    expect(sent).toEqual([]);
    expect(posted).toEqual([]);
  });

  it('hardened, the notifier leaves that page to the run, so #ops hears once', async () => {
    vi.stubEnv(REGISTRATION_MONTHLY_SPEND_CAP_ENABLED_ENV, 'true');
    vi.stubEnv('BROWSER_USE_SIGNUP_HARDENING_ENABLED', 'true');
    const f = await plannedFamily();
    const { notify, sent } = rig(null);
    expect(await notify(notice(f, atCap))).toBe('failed');
    expect(sent).toEqual([]);
    expect(posted).toEqual([]);
  });

  it('positive control: lit, another notice the model could not write pages as before', async () => {
    vi.stubEnv(REGISTRATION_MONTHLY_SPEND_CAP_ENABLED_ENV, 'true');
    const f = await plannedFamily();
    const { notify } = rig(null);
    expect(await notify(notice(f))).toBe('failed');
    expect(posted).toEqual([]);
  });
});

describe('the parent notice after a plan run', () => {
  it('texts the approving parent 1:1 with the live browser link, and keeps the link out of history and out of the model', async () => {
    const f = await plannedFamily();
    const { notify, facts, sent } = rig();
    expect(await notify(notice(f))).toBe('sent');

    expect(sent).toEqual([
      { to: f.phone, body: `Sunday is in your cart, finish in the open browser.\n${LIVE}` },
    ]);
    expect(facts[0]?.moment).toBe('run_finished');
    expect(facts[0]?.run).toMatchObject({
      outcome: 'needs_human',
      detail: 'security_code',
      charged: 'nothing',
      confirmed: false,
      sessionLabel: 'Preschool Swim Sun 10:00',
      liveBrowser: true,
      holdMinutes: 9,
    });
    expect(JSON.stringify(facts)).not.toContain(TOKEN);

    const thread = await storedThread(f.familyId);
    expect(thread).toHaveLength(1);
    expect(thread[0]).toContain('Sunday is in your cart');
    expect(thread[0]).not.toContain(TOKEN);

    const [ledger] = await db.database
      .select()
      .from(schema.channelMessages)
      .where(
        and(
          eq(schema.channelMessages.familyId, f.familyId),
          eq(schema.channelMessages.templateKey, PLAN_NOTICE_TEMPLATE),
        ),
      );
    expect(ledger).toMatchObject({ direction: 'out', providerMessageId: 'prov-1' });
    expect(ledger?.sentAt).not.toBeNull();
    // The text is Hale's last word to them about this plan: a bare stop next answers it.
    expect(await lastAsked(f)).toBe(f.offerId);
  });

  it('sends the handback registration URL in its own bubble, and keeps the sentence the model wrote', async () => {
    // VIL-977 (e): Dec 30 10:19:44 HST, dummy family handback. The sentence and the
    // registration URL went out as one captured send, separated only by a line break.
    vi.stubEnv('URL_OWN_BUBBLE_ENABLED', 'true');
    const sentence =
      "I hit an unexpected field on the form for Ada's Gymnastics - Beginner registration, so I stopped and nothing was charged. You can finish registering at the link.";
    const f = await plannedFamily();
    const { notify, sent } = rig(sentence);
    expect(
      await notify(
        notice(f, {
          outcome: 'needs_human',
          detail: 'unexpected_field',
          liveViewUrl: null,
          holdExpiresAt: null,
          cartTotalCents: null,
        }),
      ),
    ).toBe('sent');
    expect(sent.map((row) => row.body)).toEqual([sentence, URL]);
    expect(sent.every((row) => row.to === f.phone)).toBe(true);
  });

  it('tells a UTC-stored parent the Toronto open, not UTC', async () => {
    const proof = new Date('2026-12-10T20:06:00.000Z');
    const url = 'https://anc.ca.apm.activecommunities.com/toronto/activity/search/detail/207168';
    const f = await plannedFamily({ url });
    await db.database
      .update(schema.users)
      .set({ timezone: 'UTC' })
      .where(eq(schema.users.id, f.parentUserId));
    await db.database
      .update(schema.authorizedSignupOffers)
      .set({ planOpensAt: proof })
      .where(eq(schema.authorizedSignupOffers.id, f.offerId));
    const { notify, facts } = rig();
    expect(await notify(notice(f))).toBe('sent');
    expect(facts[0]?.opensAt).toEqual({
      local: 'Thu Dec 10 at 3:06 PM',
      timeZone: 'America/Toronto',
    });
  });

  it('hands an ActiveNet parent a filled registration on the generic auto path, with the live browser after the text', async () => {
    vi.stubEnv(REGISTRATION_ASSISTED_RUN_ENABLED_ENV, 'true');
    const f = await plannedFamily({
      url: 'https://anc.ca.apm.activecommunities.com/exampleville/activity/search/detail/7',
    });
    const { notify, facts, sent } = rig('Ada is filled in for Sunday: check it, submit and pay.');
    expect(
      await notify(
        notice(f, {
          outcome: 'ready_for_parent',
          detail: 'none',
          holdExpiresAt: new Date(NOW.getTime() + 15 * 60_000),
        }),
      ),
    ).toBe('sent');

    expect(sent[0]?.body).toBe(`Ada is filled in for Sunday: check it, submit and pay.\n${LIVE}`);
    expect(facts[0]).toMatchObject({
      moment: 'run_finished',
      mode: 'auto',
      paymentEnabled: false,
      run: { outcome: 'ready_for_parent', liveBrowser: true, holdMinutes: 15, confirmed: false },
    });
    expect(JSON.stringify(facts)).not.toContain(TOKEN);
    const thread = await storedThread(f.familyId);
    expect(thread[0]).toContain('Ada is filled in for Sunday');
    expect(thread[0]).not.toContain(TOKEN);
  });

  it('a live view on any other host is never sent: the registration page is', async () => {
    const f = await plannedFamily();
    const { notify, facts, sent } = rig();
    const foreign = `https://live.browser-use.example.test/s/${TOKEN}`;
    expect(await notify(notice(f, { liveViewUrl: foreign }))).toBe('sent');
    expect(sent[0]?.body).toBe(`Sunday is in your cart, finish in the open browser.\n${URL}`);
    expect(facts[0]?.run?.liveBrowser).toBe(false);
  });

  it('a confirmed registration carries no link', async () => {
    const f = await plannedFamily();
    const { notify, sent } = rig('Ada is registered for Sunday.');
    const result = await notify(
      notice(f, {
        outcome: 'completed',
        detail: 'none',
        confirmationNumber: 'R-1',
        amountChargedCents: 9800,
        liveViewUrl: null,
        holdExpiresAt: null,
      }),
    );
    expect(result).toBe('sent');
    expect(sent[0]?.body).toBe('Ada is registered for Sunday.');
  });

  it('a parent who left the family is not texted, though their channel still works', async () => {
    const f = await plannedFamily();
    await db.database
      .delete(schema.familyMembers)
      .where(eq(schema.familyMembers.userId, f.parentUserId));
    const { notify, writer, transport } = rig();
    expect(await notify(notice(f))).toBe('withheld');
    expect(writer.write).not.toHaveBeenCalled();
    expect(transport.send).not.toHaveBeenCalled();
  });

  it('a parent whose channel is no longer enrolled is not texted, and the code names no reason', async () => {
    const f = await plannedFamily({ enrolled: false });
    const { notify, writer, transport } = rig();
    expect(await notify(notice(f))).toBe('withheld');
    expect(writer.write).not.toHaveBeenCalled();
    expect(transport.send).not.toHaveBeenCalled();
  });

  it('a text the model could not write is a named failure, and nothing is sent', async () => {
    const f = await plannedFamily();
    const { notify, transport } = rig(null);
    expect(await notify(notice(f))).toBe('failed');
    expect(transport.send).not.toHaveBeenCalled();
    expect(await lastAsked(f)).toBeNull();
  });

  it('tells the writer what the run charged, from the engine: unknown is never nothing', async () => {
    const placed = await plannedFamily();
    const unknown = rig();
    await unknown.notify(
      notice(placed, { detail: 'review_placed_order', charged: 'unknown', cartTotalCents: 9800 }),
    );
    expect(unknown.facts[0]?.run).toMatchObject({
      detail: 'review_placed_order',
      amountChargedCents: null,
      charged: 'unknown',
    });

    const paid = await plannedFamily();
    const cents = rig();
    await cents.notify(
      notice(paid, {
        outcome: 'completed',
        detail: 'none',
        amountChargedCents: 9800,
        charged: { cents: 9800 },
        confirmationNumber: 'R-55120',
        liveViewUrl: null,
      }),
    );
    expect(cents.facts[0]?.run).toMatchObject({ confirmed: true, charged: { cents: 9800 } });
  });

  it('a second notice for the same plan is not sent twice', async () => {
    const f = await plannedFamily();
    const { notify, sent } = rig();
    await notify(notice(f));
    await notify(notice(f));
    expect(sent).toHaveLength(1);
  });

  it('a retry failure notice is sent, and a duplicate of that attempt is not', async () => {
    vi.stubEnv('SIGNUP_PLAN_NOTICE_PER_ATTEMPT_ENABLED', 'true');
    const f = await plannedFamily();
    const { notify, sent } = rig('The sign-up did not go through.');
    const failed = {
      outcome: 'error' as const,
      detail: 'engine_threw' as const,
      liveViewUrl: null,
      holdExpiresAt: null,
      cartTotalCents: null,
      choiceIndex: null,
    };
    expect(await notify(notice(f, { ...failed, runId: 'run-attempt-1' }))).toBe('sent');
    expect(sent).toHaveLength(1);
    expect(await notify(notice(f, { ...failed, runId: 'run-attempt-2' }))).toBe('sent');
    expect(sent).toHaveLength(2);
    expect(await notify(notice(f, { ...failed, runId: 'run-attempt-2' }))).toBe('sent');
    expect(sent).toHaveLength(2);
  });

  it('a retry with no run id still sends, keyed by that claim plan_started', async () => {
    vi.stubEnv('SIGNUP_PLAN_NOTICE_PER_ATTEMPT_ENABLED', 'true');
    const f = await plannedFamily();
    const { notify, sent } = rig('The sign-up did not go through.');
    const failed = {
      outcome: 'error' as const,
      detail: 'engine_threw' as const,
      liveViewUrl: null,
      holdExpiresAt: null,
      cartTotalCents: null,
      choiceIndex: null,
      runId: null,
    };
    const started = (at: Date) =>
      db.database.insert(schema.auditLog).values({
        familyId: f.familyId,
        actor: f.parentUserId,
        actionTaken: 'authorized_signup_step',
        targetTable: 'authorized_signup_offers',
        targetId: f.offerId,
        after: { step: 'plan_started' },
        occurredAt: at,
      });
    await started(new Date('2026-12-30T21:00:00.000Z'));
    expect(await notify(notice(f, failed))).toBe('sent');
    expect(sent).toHaveLength(1);
    await started(new Date('2026-12-30T21:10:00.000Z'));
    expect(await notify(notice(f, failed))).toBe('sent');
    expect(sent).toHaveLength(2);
    expect(await notify(notice(f, failed))).toBe('sent');
    expect(sent).toHaveLength(2);
  });
});

describe('a checkout-stop notice through the parent send gate', () => {
  // The stipulated text is a send-path fixture, not a model judgement. The real
  // payment-stop writer has its own skill; here the gate is what is under test.
  const CLAIM = 'Your sign-up is underway.';

  beforeEach(() => {
    vi.stubEnv(PAYMENT_HANDOFF_ENABLED_ENV, 'true');
    vi.stubEnv('PAYMENT_HANDOFF_FAMILIES', '');
  });

  function gatedRig(text: string) {
    const sent: { to: string; body: string }[] = [];
    const writer: PlanReplyWriter = {
      write: vi.fn(async () => 'the plan writer must not run on a payment stop'),
    };
    const transport: ChannelTransport = {
      send: vi.fn(async (input: { to: string; body: string }) => {
        // Linq and preview capture both gate the body at the outbound seam.
        const body = await gateParentText(input.body);
        if (body !== null) sent.push({ to: input.to, body });
        return { providerMessageId: `prov-${sent.length}` };
      }),
    } as unknown as ChannelTransport;
    const notify = createPlanNotifier(db.database, {
      writer,
      paymentWriter: {
        write: async () => ({ status: 'written', text }),
      },
      transport,
      now: () => NOW,
    });
    return { notify, sent, writer };
  }

  it('delivers the model-written payment-stop text when a signup run reached checkout', async () => {
    const f = await plannedFamily();
    const { notify, sent, writer } = gatedRig(CLAIM);
    expect(
      await notify(
        notice(f, {
          outcome: 'needs_human',
          detail: 'no_saved_card',
          charged: 'nothing',
          amountChargedCents: 0,
          cartTotalCents: 9800,
          runId: 'run-checkout-1',
          sessionId: 'session-checkout-1',
          browserId: 'browser-checkout-1',
        }),
      ),
    ).toBe('sent');
    expect(writer.write).not.toHaveBeenCalled();
    expect(sent).toEqual([{ to: f.phone, body: CLAIM }]);
    expect(sent[0]?.body).toBe(CLAIM);
  });

  it('replaces a signup-progress claim on a payment-stop notice with no run', async () => {
    const f = await plannedFamily();
    const { notify, sent } = gatedRig(CLAIM);
    expect(
      await notify(
        notice(f, {
          outcome: 'needs_human',
          detail: 'no_saved_card',
          charged: 'nothing',
          amountChargedCents: 0,
          runId: null,
        }),
      ),
    ).toBe('sent');
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).not.toBe(CLAIM);
    expect(sent[0]?.body).not.toMatch(/Tell me which class/);
  });
});

describe('the login card in a prep notice', () => {
  const CARD = 'https://app.villagehale.com/l/AbCdef1234';
  const PARTS = [
    { type: 'text', body: 'Hale needs the swim login for Saturday.' },
    // A row id the door stamps once the card goes; these tests read the sends, not the row.
    { type: 'link', url: CARD, loginLinkId: '7d0c6a52-3f1e-4c55-9a43-2b8f1c9e0a11' },
    { type: 'text', body: 'It takes a minute.' },
  ] as const;

  function phoneTransport(carried: { transport?: 'imessage'; chatId?: string }) {
    const bodies: string[] = [];
    const transport: ChannelTransport = {
      async send(input) {
        bodies.push(input.body);
        return { providerMessageId: `prov-${bodies.length}`, ...carried };
      },
    };
    return { transport, bodies };
  }

  function linqFetch() {
    return vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      Response.json({ message: { id: 'card-1' } }, { status: 201 }),
    );
  }

  async function ledger(familyId: string) {
    return db.database
      .select()
      .from(schema.channelMessages)
      .where(eq(schema.channelMessages.familyId, familyId));
  }

  it('sends the card as a Linq link part on iMessage, and ledgers every send', async () => {
    vi.stubEnv('LINQ_API_KEY', 'linq_test_key_not_a_secret');
    const f = await plannedFamily();
    const { transport, bodies } = phoneTransport({ transport: 'imessage', chatId: 'chat-1' });
    const fetchMock = linqFetch();
    const deliver = createPlanPrepDeliver(db.database, { transport, fetch: fetchMock });
    expect(await lastAsked(f)).toBeNull();

    const delivered = await deliver({
      familyId: f.familyId,
      parentUserId: f.parentUserId,
      offerId: f.offerId,
      kind: 'login_ask',
      noticeKey: null,
      parts: PARTS,
      now: NOW,
    });

    expect(delivered).toBe('sent');
    // The notice reached them: their next bare answer is this plan's.
    expect(await lastAsked(f)).toBe(f.offerId);
    expect(bodies).toEqual(['Hale needs the swim login for Saturday.', 'It takes a minute.']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const sentBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(sentBody.message.parts).toEqual([{ type: 'link', value: CARD }]);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('chat-1');
    const rows = await ledger(f.familyId);
    expect(
      rows.map((row) => [row.templateKey, row.providerMessageId, row.channel, row.status]),
    ).toEqual(
      expect.arrayContaining([
        [`${PLAN_PREP_TEMPLATE}:login_ask`, 'prov-1', 'imessage', 'sent'],
        ['linq:link_preview', 'card-1', 'imessage', 'sent'],
        [`${PLAN_PREP_TEMPLATE}:login_ask`, 'prov-2', 'imessage', 'sent'],
      ]),
    );
    expect(rows).toHaveLength(3);
  });

  it('sends the card as its own text off iMessage, and names that fallback without the link', async () => {
    const f = await plannedFamily();
    const { transport, bodies } = phoneTransport({});
    const fetchMock = linqFetch();
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const deliver = createPlanPrepDeliver(db.database, { transport, fetch: fetchMock });

    const delivered = await deliver({
      familyId: f.familyId,
      parentUserId: f.parentUserId,
      offerId: f.offerId,
      kind: 'account_prep',
      noticeKey: null,
      parts: PARTS,
      now: NOW,
    });

    expect(delivered).toBe('sent');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(bodies).toEqual(['Hale needs the swim login for Saturday.', CARD, 'It takes a minute.']);
    const rows = await ledger(f.familyId);
    expect(rows.map((row) => [row.templateKey, row.channel, row.status]).sort()).toEqual([
      ['linq:link_text', 'sms', 'queued'],
      [`${PLAN_PREP_TEMPLATE}:account_prep`, 'sms', 'queued'],
      [`${PLAN_PREP_TEMPLATE}:account_prep`, 'sms', 'queued'],
    ]);
    const logged = JSON.stringify(info.mock.calls);
    expect(logged).toContain('not_imessage');
    expect(logged).not.toContain(CARD);
    info.mockRestore();
  });

  it('stops at a refused text, marks its row failed, and sends nothing after it', async () => {
    const f = await plannedFamily();
    const transport: ChannelTransport = {
      async send() {
        throw new LinqSendError('21610', 400, true);
      },
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchMock = linqFetch();
    const deliver = createPlanPrepDeliver(db.database, { transport, fetch: fetchMock });

    const delivered = await deliver({
      familyId: f.familyId,
      parentUserId: f.parentUserId,
      offerId: f.offerId,
      kind: 'login_ask',
      noticeKey: null,
      parts: PARTS,
      now: NOW,
    });

    expect(delivered).toBe('failed');
    expect(fetchMock).not.toHaveBeenCalled();
    // Nothing reached them, so nothing about this plan is the text they got last.
    expect(await lastAsked(f)).toBeNull();
    const rows = await ledger(f.familyId);
    expect(rows.map((row) => [row.templateKey, row.status, row.errorCode])).toEqual([
      [`${PLAN_PREP_TEMPLATE}:login_ask`, 'failed', '21610'],
    ]);
    warn.mockRestore();
  });

  it('a sweep that stopped after the first bubble sends the rest next time, never that bubble again', async () => {
    const f = await plannedFamily();
    const sent: { to: string; body: string }[] = [];
    let refuseLink = true;
    const transport: ChannelTransport = {
      async send(input) {
        if (refuseLink && input.body.includes('/l/')) throw new LinqSendError('30003', 400, false);
        sent.push({ to: input.to, body: input.body });
        return { providerMessageId: `prov-${sent.length}` };
      },
    };
    const deps = {
      writer: {
        write: async () => ({
          bubbles: ['Hale needs the swim login.', 'It takes a minute.'],
          card: null,
        }),
      },
      deliver: createPlanPrepDeliver(db.database, { transport, fetch: linqFetch() }),
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const before = new Date(OPENS.getTime() - 10 * 60 * 60_000);
    const mine = (notices: { offerId: string }[]) => notices.filter((n) => n.offerId === f.offerId);

    const first = await runDueSignupPlanPrep(db.database, { now: before }, deps);
    expect(mine(first.notices)).toEqual([
      { offerId: f.offerId, kind: 'login_ask', outcome: 'failed' },
    ]);
    // Its text reached them before the link failed: the plan is the ask they got last.
    expect(await lastAsked(f)).toBe(f.offerId);
    const afterText = await askedSeq(f.offerId);
    refuseLink = false;
    const second = await runDueSignupPlanPrep(db.database, { now: before }, deps);
    expect(mine(second.notices)).toEqual([
      { offerId: f.offerId, kind: 'login_ask', outcome: 'sent' },
    ]);
    // The bubble that went this time is later than the one that went before.
    expect(await askedSeq(f.offerId)).toBeGreaterThan(afterText as number);

    const toParent = sent.filter((s) => s.to === f.phone).map((s) => s.body);
    expect(toParent).toEqual([
      'Hale needs the swim login.',
      expect.stringMatching(/^https:\/\/app\.villagehale\.com\/l\/[0-9A-Za-z]{10}$/),
      'It takes a minute.',
    ]);
    const keys = (await ledger(f.familyId))
      .filter((row) => row.templateKey === `${PLAN_PREP_TEMPLATE}:login_ask`)
      .map((row) => row.dedupeKey)
      .sort();
    expect(keys).toEqual([
      `${PLAN_PREP_TEMPLATE}:${f.offerId}:login_ask:0`,
      `${PLAN_PREP_TEMPLATE}:${f.offerId}:login_ask:1`,
    ]);
    warn.mockRestore();
    error.mockRestore();
  });

  it('a sweep whose card went but whose next bubble did not sends the rest with that same card, never a second', async () => {
    const f = await plannedFamily();
    const sent: { to: string; body: string }[] = [];
    let refuseSecond = true;
    const transport: ChannelTransport = {
      async send(input) {
        if (refuseSecond && input.body === 'It takes a minute.') {
          throw new LinqSendError('30003', 400, false);
        }
        sent.push({ to: input.to, body: input.body });
        return { providerMessageId: `prov-${sent.length}` };
      },
    };
    const deps = {
      writer: {
        write: async () => ({
          bubbles: ['Hale needs the swim login.', 'It takes a minute.'],
          card: { title: 'Swim login', description: 'Preschool Swim Sat 9:00' },
        }),
      },
      deliver: createPlanPrepDeliver(db.database, { transport, fetch: linqFetch() }),
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const before = new Date(OPENS.getTime() - 10 * 60 * 60_000);
    const mine = (notices: { offerId: string }[]) => notices.filter((n) => n.offerId === f.offerId);

    const first = await runDueSignupPlanPrep(db.database, { now: before }, deps);
    expect(mine(first.notices)).toEqual([
      { offerId: f.offerId, kind: 'login_ask', outcome: 'failed' },
    ]);
    refuseSecond = false;
    const second = await runDueSignupPlanPrep(
      db.database,
      { now: new Date(before.getTime() + 60_000) },
      deps,
    );
    expect(mine(second.notices)).toEqual([
      { offerId: f.offerId, kind: 'login_ask', outcome: 'sent' },
    ]);

    const toParent = sent.filter((s) => s.to === f.phone).map((s) => s.body);
    expect(toParent).toEqual([
      'Hale needs the swim login.',
      expect.stringMatching(/^https:\/\/app\.villagehale\.com\/l\/[0-9A-Za-z]{10}$/),
      'It takes a minute.',
    ]);
    const code = (toParent[1] ?? '').split('/').pop() as string;
    expect(
      await lookupLoginLink(db.database, code, new Date(before.getTime() + 60_000)),
    ).toMatchObject({ ok: true, purpose: { kind: 'login_ask', card: { title: 'Swim login' } } });
    const cards = await db.database
      .select({ sentAt: schema.providerLoginLinks.sentAt })
      .from(schema.providerLoginLinks)
      .where(eq(schema.providerLoginLinks.offerId, f.offerId));
    expect(cards).toEqual([{ sentAt: before }]);
    warn.mockRestore();
    info.mockRestore();
  });

  it('sends a bubble whose first try failed, and a one-off notice every time', async () => {
    const f = await plannedFamily();
    const bodies: string[] = [];
    let refuse = true;
    const transport: ChannelTransport = {
      async send(input) {
        if (refuse) throw new LinqSendError('30003', 400, false);
        bodies.push(input.body);
        return { providerMessageId: `prov-${bodies.length}` };
      },
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const deliver = createPlanPrepDeliver(db.database, { transport, fetch: linqFetch() });
    const once = {
      familyId: f.familyId,
      parentUserId: f.parentUserId,
      offerId: f.offerId,
      kind: 'pre_open' as const,
      noticeKey: `${f.offerId}:pre_open`,
      parts: [{ type: 'text', body: 'Swim opens in 30 minutes.' }] as const,
      now: NOW,
    };
    expect(await deliver(once)).toBe('failed');
    refuse = false;
    expect(await deliver(once)).toBe('sent');
    expect(await deliver(once)).toBe('sent');
    expect(bodies).toEqual(['Swim opens in 30 minutes.']);
    const rows = (await ledger(f.familyId)).filter(
      (row) => row.dedupeKey === `${PLAN_PREP_TEMPLATE}:${f.offerId}:pre_open:0`,
    );
    expect(rows.map((row) => [row.status, row.providerMessageId])).toEqual([['queued', 'prov-1']]);

    // Positive control: the same bubble with no notice key is a one-off, and goes each time.
    const oneOff = { ...once, kind: 'password_rejected' as const, noticeKey: null };
    expect(await deliver(oneOff)).toBe('sent');
    expect(await deliver(oneOff)).toBe('sent');
    expect(bodies).toHaveLength(3);
    warn.mockRestore();
  });
});

/**
 * VIL-682 K5 · the model's bubbles and the login card of one prep notice, on a chat Linq
 * said is iMessage, arrive about two seconds apart with typing up between, the same as
 * every other multi-bubble send. The pause before the card is a pause before a bubble too.
 */
describe('a prep notice on an iMessage chat arrives paced', () => {
  const CARD = 'https://app.villagehale.com/l/AbCdef1234';
  const PARTS = [
    { type: 'text', body: 'Hale needs the swim login for Saturday.' },
    { type: 'link', url: CARD, loginLinkId: '7d0c6a52-3f1e-4c55-9a43-2b8f1c9e0a11' },
    { type: 'text', body: 'It takes a minute.' },
  ] as const;

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /** The parent's own text on `chat-1`, with the service Linq said carried it. */
  async function saidOnChat(
    f: { familyId: string; parentUserId: string },
    service: 'iMessage' | 'SMS',
  ) {
    seq += 1;
    await db.database.insert(schema.channelMessages).values({
      familyId: f.familyId,
      parentUserId: f.parentUserId,
      channel: 'imessage',
      direction: 'in',
      category: 'reply',
      providerMessageId: `in-paced-${seq}`,
      providerChatId: 'chat-1',
      providerService: service,
      status: 'delivered',
      body: 'ok',
      sentAt: NOW,
    });
  }

  /** Run on the fake clock, stepping it until the work settles. */
  async function onFakeClock<T>(work: Promise<T>): Promise<T> {
    let settled = false;
    void work.finally(() => {
      settled = true;
    });
    while (!settled) await vi.advanceTimersByTimeAsync(100);
    return work;
  }

  /** Each send of the notice and each typing call, as milliseconds from the first send.
   * `refuse` makes Linq refuse that part for good, handed back as a value, not thrown. */
  async function timeline(
    flag: 'true' | 'false',
    service: 'iMessage' | 'SMS' | null,
    refuse?: 'last text' | 'card',
  ) {
    vi.stubEnv('LINQ_API_KEY', 'linq_test_key_not_a_secret');
    vi.stubEnv('COACH_BUBBLES_ENABLED', flag);
    const f = await plannedFamily();
    if (service) await saidOnChat(f, service);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const start = Date.now();
    const events: Array<[number, string]> = [];
    const transport: ChannelTransport = {
      async send(input) {
        events.push([Date.now() - start, input.body]);
        const refused =
          (refuse === 'last text' && input.body === PARTS[2].body) ||
          (refuse === 'card' && input.body === CARD);
        if (refused) throw new LinqSendError('1002', 400, true);
        return {
          providerMessageId: `prov-${events.length}`,
          transport: 'imessage',
          chatId: 'chat-1',
        };
      },
    };
    // The login card goes through the deliver's own fetch; typing through Linq's.
    const card = vi.fn(async () => {
      events.push([Date.now() - start, 'card']);
      return refuse === 'card'
        ? Response.json({ error: { code: 1002 } }, { status: 400 })
        : Response.json({ message: { id: 'card-1' } }, { status: 201 });
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        if (String(url).endsWith('/chats/chat-1/typing')) {
          events.push([Date.now() - start, `typing ${init?.method}`]);
        }
        return new Response(null, { status: 204 });
      }),
    );
    const deliver = createPlanPrepDeliver(db.database, { transport, fetch: card });
    const delivered = await onFakeClock(
      deliver({
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        offerId: f.offerId,
        kind: 'login_ask',
        noticeKey: null,
        parts: PARTS,
        now: NOW,
      }),
    );
    expect(delivered).toBe(refuse ? 'failed' : 'sent');
    return events;
  }

  it('lit, on a chat Linq said is iMessage: text, card, text a short gap apart, typing up before each later one', async () => {
    expect(await timeline('true', 'iMessage')).toEqual([
      [0, 'Hale needs the swim login for Saturday.'],
      [0, 'typing POST'],
      [BUBBLE_GAP_MS, 'card'],
      [BUBBLE_GAP_MS, 'typing POST'],
      [2 * BUBBLE_GAP_MS, 'It takes a minute.'],
    ]);
  });

  // Linq refusing for good comes back as a value (`skipped`, `not_sent`), not a throw.
  // Typing put up for that part must come down: nothing follows it.
  it('lit: a last text Linq refused for good takes typing down', async () => {
    expect(await timeline('true', 'iMessage', 'last text')).toEqual([
      [0, 'Hale needs the swim login for Saturday.'],
      [0, 'typing POST'],
      [BUBBLE_GAP_MS, 'card'],
      [BUBBLE_GAP_MS, 'typing POST'],
      [2 * BUBBLE_GAP_MS, 'It takes a minute.'],
      [2 * BUBBLE_GAP_MS, 'typing DELETE'],
    ]);
  });

  it('lit: a login card that did not go, nor its text, takes typing down', async () => {
    expect(await timeline('true', 'iMessage', 'card')).toEqual([
      [0, 'Hale needs the swim login for Saturday.'],
      [0, 'typing POST'],
      [BUBBLE_GAP_MS, 'card'],
      [BUBBLE_GAP_MS, CARD],
      [BUBBLE_GAP_MS, 'typing DELETE'],
    ]);
  });

  it.each([
    ['dark, on iMessage', 'false', 'iMessage'],
    ['lit, but Linq said the chat is SMS', 'true', 'SMS'],
    ['lit, and Linq never said what the chat is', 'true', null],
  ] as const)('%s: the parts go back to back, with no typing', async (_label, flag, service) => {
    expect(await timeline(flag, service)).toEqual([
      [0, 'Hale needs the swim login for Saturday.'],
      [0, 'card'],
      [0, 'It takes a minute.'],
    ]);
  });
});
