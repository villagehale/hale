import { schema } from '@hale/db';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelTransport } from '~/lib/channel/intake/transport';
import type { LinqSignal } from '~/lib/channel/linq/payload';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import type { SignupApprovalAskFacts } from './approval-ask';
import { runSignupApprovalClock } from './approval-clock';
import type { BrowserUseSignupResult } from './browser-use/engine';
import { storeProviderSession } from './browser-use/vault';
import { deliverSignupBubbles } from './deliver-bubbles';
import { AUTHORIZED_SIGNUP_ENABLED_ENV } from './flag';
import type { SignupOutcomeFacts } from './outcome-reply';
import { runAuthorizedSignup } from './run';
import { considerSignupReaction } from './signal';
import { recordSignupOffer } from './store';
import { echoOutcomeWriter } from './test-models';
import type { SignupBrowser } from './types';

const NOW = new Date('2026-12-01T15:00:00.000Z');
let phoneN = 200;
let askN = 0;

function nextPhone(): string {
  phoneN += 1;
  return `+1437555${String(phoneN).padStart(4, '0')}`;
}

function nextAsk(): string {
  askN += 1;
  return `linq-ask-${askN}`;
}

function auditStep(after: unknown): string | undefined {
  if (typeof after !== 'object' || after === null || !('step' in after)) return undefined;
  return typeof after.step === 'string' ? after.step : undefined;
}

let db: TestDb;

beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db.close();
});
beforeEach(() => {
  vi.stubEnv(AUTHORIZED_SIGNUP_ENABLED_ENV, 'on');
  vi.stubEnv('BROWSER_USE_SIGNUP_ENABLED', '');
  vi.stubEnv('REGISTRATION_PREFLIGHT_ENABLED', '');
  vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
});

function signal(phone: string, over: Partial<LinqSignal> = {}): LinqSignal {
  return {
    event: 'reaction.added',
    chatId: 'chat-1',
    messageId: over.messageId ?? 'linq-ask-missing',
    reactionType: 'like',
    optionId: null,
    senderHandle: phone,
    participantHandle: null,
    actorHandle: null,
    isFromMe: false,
    participantIsMe: false,
    handles: [],
    isGroup: false,
    ...over,
  };
}

async function familyWithAsk(input?: {
  priceCents?: number | null;
  shownPriceCents?: number | null;
  sessions?: {
    id: string;
    label: string;
    startsAt: string;
    endsAt: string;
    full: boolean;
    priceCents: number | null;
  }[];
}) {
  const seeded = await seedFamily(db.database);
  await db.database
    .update(schema.families)
    .set({ postalCode: 'Z9Z 9Z9' })
    .where(eq(schema.families.id, seeded.familyId));
  const childId = await seedChild(db.database, seeded.familyId, 'Ada', 40, undefined, NOW);
  const phone = nextPhone();
  await db.database.insert(schema.parentChannels).values({
    userId: seeded.parentUserId,
    familyId: seeded.familyId,
    kind: 'sms',
    phoneE164Encrypted: encryptString(phone),
    phoneE164Hash: phoneBlindIndex(phone),
    verifiedAt: new Date(NOW.getTime() - 86_400_000),
  });
  const askId = nextAsk();
  const sessions = input?.sessions ?? [
    {
      id: 'sat-9',
      label: 'Sat 9am',
      startsAt: '2026-12-13T14:00:00.000Z',
      endsAt: '2026-12-13T15:00:00.000Z',
      full: false,
      priceCents: input?.priceCents === undefined ? 8500 : input.priceCents,
    },
  ];
  const stored = await recordSignupOffer(db.database, {
    familyId: seeded.familyId,
    childId,
    parentUserId: seeded.parentUserId,
    activityKey: 'sat-swim',
    activityLabel: 'Saturday swim',
    registrationUrl: 'http://127.0.0.1/register',
    sessions,
    approvedPriceCents: null,
    now: NOW,
  });
  if (!stored.ok) throw new Error(stored.reason);
  await db.database
    .update(schema.authorizedSignupOffers)
    .set({
      askProviderMessageIds: [askId],
      proposedSessionId:
        sessions.filter((session) => !session.full).length === 1 ? sessions[0]?.id : null,
      shownPriceCents: input?.shownPriceCents === undefined ? 8500 : input.shownPriceCents,
      askedInGroup: false,
    })
    .where(eq(schema.authorizedSignupOffers.id, stored.id));
  return { ...seeded, childId, offerId: stored.id, phone, askId };
}

let outboundN = 0;

function recordingTransport(): {
  transport: ChannelTransport;
  sent: { body: string; providerMessageId: string; chatId: string | null }[];
} {
  const sent: { body: string; providerMessageId: string; chatId: string | null }[] = [];
  return {
    sent,
    transport: {
      async send(input) {
        outboundN += 1;
        const providerMessageId = `out-${outboundN}`;
        sent.push({
          body: input.body,
          providerMessageId,
          chatId: input.replyIn?.chatId ?? null,
        });
        return {
          providerMessageId,
          transport: 'imessage',
          chatId: input.replyIn?.chatId ?? 'chat-1',
        };
      },
    },
  };
}

const quiet = recordingTransport();

const ports = {
  outcomeWriter: echoOutcomeWriter(),
  browser: null,
  approvalAsk: { write: async () => null },
  typing: false as const,
  announce: async () => undefined,
  transport: quiet.transport,
};

describe('signup tapback approval', () => {
  it('a like on the ask is a yes for that child, session, and price, and opens no second path', async () => {
    const seeded = await familyWithAsk();
    const response = await considerSignupReaction(
      db.database,
      signal(seeded.phone, { messageId: seeded.askId }),
      NOW,
      ports,
    );
    expect(await response?.json()).toMatchObject({
      outcome: 'signup_reaction',
      result: 'browser_unavailable',
    });
    const [offer] = await db.database
      .select()
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.id, seeded.offerId));
    expect(offer?.status).toBe('handed_back');
    const audits = await db.database
      .select({ after: schema.auditLog.after })
      .from(schema.auditLog)
      .where(
        and(
          eq(schema.auditLog.familyId, seeded.familyId),
          eq(schema.auditLog.actionTaken, 'authorized_signup_step'),
        ),
      );
    const authorized = audits
      .map((row) => row.after)
      .find((after) => auditStep(after) === 'authorized');
    expect(authorized).toMatchObject({
      sessionId: 'sat-9',
      shownPriceCents: 8500,
      surface: 'tapback',
      authorizingParentUserId: seeded.parentUserId,
    });
  });

  it('a like on any other message is not a yes', async () => {
    const seeded = await familyWithAsk();
    const response = await considerSignupReaction(
      db.database,
      signal(seeded.phone, { messageId: 'some-other-bubble' }),
      NOW,
      ports,
    );
    expect(response).toBeNull();
    const [offer] = await db.database
      .select({ status: schema.authorizedSignupOffers.status })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.id, seeded.offerId));
    expect(offer?.status).toBe('pending');
  });

  it('a dislike hands the offer back, and a question does not submit', async () => {
    const declined = await familyWithAsk();
    await considerSignupReaction(
      db.database,
      signal(declined.phone, { messageId: declined.askId, reactionType: 'dislike' }),
      NOW,
      ports,
    );
    const [afterNo] = await db.database
      .select({ status: schema.authorizedSignupOffers.status })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.id, declined.offerId));
    expect(afterNo?.status).toBe('handed_back');

    const asked = await familyWithAsk();
    const response = await considerSignupReaction(
      db.database,
      signal(asked.phone, { messageId: asked.askId, reactionType: 'question' }),
      NOW,
      ports,
    );
    expect((await response?.json())?.result).toBe('clarify');
    const [afterQuestion] = await db.database
      .select({ status: schema.authorizedSignupOffers.status })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.id, asked.offerId));
    expect(afterQuestion?.status).toBe('pending');
  });

  it('taking the like back before the browser opens leaves the offer pending', async () => {
    const seeded = await familyWithAsk();
    await db.database
      .update(schema.authorizedSignupOffers)
      .set({
        authorizingMessageId: '00000000-0000-4000-8000-000000000001',
        authorizingParentUserId: seeded.parentUserId,
        approvedPriceCents: 8500,
      })
      .where(eq(schema.authorizedSignupOffers.id, seeded.offerId));
    const response = await considerSignupReaction(
      db.database,
      signal(seeded.phone, {
        messageId: seeded.askId,
        event: 'reaction.removed',
        reactionType: 'like',
      }),
      NOW,
      ports,
    );
    expect((await response?.json())?.outcome).toBe('signup_approval_voided');
    const [offer] = await db.database
      .select()
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.id, seeded.offerId));
    expect(offer?.status).toBe('pending');
    expect(offer?.authorizingMessageId).toBeNull();
    expect(offer?.approvedPriceCents).toBeNull();
  });

  it('a like after the price changed asks again and does not open the browser', async () => {
    const seeded = await familyWithAsk({ priceCents: 13500, shownPriceCents: 8500 });
    const response = await considerSignupReaction(
      db.database,
      signal(seeded.phone, { messageId: seeded.askId }),
      NOW,
      ports,
    );
    expect((await response?.json())?.result).toBe('price_change');
    const [offer] = await db.database
      .select()
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.id, seeded.offerId));
    expect(offer?.status).toBe('pending');
    expect(offer?.shownPriceCents).toBe(13500);
    expect(offer?.askProviderMessageIds).toEqual([]);
    expect(offer?.authorizingMessageId).toBeNull();
  });

  it('the reply "2" is a yes for the second open session, and the consent model is not asked', async () => {
    const seeded = await familyWithAsk({
      sessions: [
        {
          id: 'tue',
          label: 'Tue 4:30',
          startsAt: '2026-12-08T21:30:00.000Z',
          endsAt: '2026-12-08T22:30:00.000Z',
          full: false,
          priceCents: 8500,
        },
        {
          id: 'thu',
          label: 'Thu 4:30',
          startsAt: '2026-12-10T21:30:00.000Z',
          endsAt: '2026-12-10T22:30:00.000Z',
          full: false,
          priceCents: 8500,
        },
      ],
    });
    const [inbound] = await db.database
      .insert(schema.channelMessages)
      .values({
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        channel: 'imessage',
        direction: 'in',
        category: 'reply',
        body: '2',
        inGroup: false,
        status: 'delivered',
        sentAt: NOW,
      })
      .returning({ id: schema.channelMessages.id });
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        body: '2',
        inboundChannelMessageId: inbound?.id ?? null,
        existingThread: true,
        now: NOW,
      },
      {
        ...ports,
        consentReader: {
          async read() {
            throw new Error('the consent model must not be asked for a sole number');
          },
        },
      },
    );
    expect(result.outcome).toBe('browser_unavailable');
    const audits = await db.database
      .select({ after: schema.auditLog.after })
      .from(schema.auditLog)
      .where(eq(schema.auditLog.familyId, seeded.familyId));
    const authorized = audits
      .map((row) => row.after)
      .find((after) => auditStep(after) === 'authorized');
    expect(authorized).toMatchObject({ sessionId: 'thu', surface: 'text' });
  });

  it('a typed yes in a group the ask was not sent to is still held', async () => {
    const seeded = await familyWithAsk();
    const [inbound] = await db.database
      .insert(schema.channelMessages)
      .values({
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        channel: 'imessage',
        direction: 'in',
        category: 'reply',
        body: 'yes',
        inGroup: true,
        status: 'delivered',
        sentAt: NOW,
      })
      .returning({ id: schema.channelMessages.id });
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        body: 'yes',
        inboundChannelMessageId: inbound?.id ?? null,
        existingThread: true,
        now: NOW,
      },
      ports,
    );
    expect(result.outcome).toBe('asks_held_for_private');
    const [offer] = await db.database
      .select({ status: schema.authorizedSignupOffers.status })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.id, seeded.offerId));
    expect(offer?.status).toBe('pending');
  });
});

describe('signup approval clock', () => {
  it('closes a past ask once and does not submit it', async () => {
    const seeded = await familyWithAsk();
    await db.database
      .update(schema.authorizedSignupOffers)
      .set({ replyBy: new Date(NOW.getTime() - 60_000), reminderAt: null })
      .where(eq(schema.authorizedSignupOffers.id, seeded.offerId));
    const sent: string[] = [];
    const write = async () => ({
      bubbles: ['Ada, Sat 9am closed. $85, you pay them.'],
      attachLink: true,
    });
    const send = async (input: { dedupeKey: string }) => {
      sent.push(input.dedupeKey);
      return 'sent' as const;
    };
    const first = await runSignupApprovalClock(db.database, { now: NOW, write, send });
    const second = await runSignupApprovalClock(db.database, { now: NOW, write, send });
    expect(first.closed).toBeGreaterThanOrEqual(1);
    expect(sent.filter((key) => key.includes(seeded.offerId))).toHaveLength(1);
    expect(second.closed).toBe(0);
    const [offer] = await db.database
      .select({ status: schema.authorizedSignupOffers.status })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.id, seeded.offerId));
    expect(offer?.status).toBe('handed_back');
  });

  it('reminds once', async () => {
    const seeded = await familyWithAsk();
    await db.database
      .update(schema.authorizedSignupOffers)
      .set({
        replyBy: new Date(NOW.getTime() + 86_400_000),
        reminderAt: new Date(NOW.getTime() - 60_000),
        remindedAt: null,
      })
      .where(eq(schema.authorizedSignupOffers.id, seeded.offerId));
    const sent: string[] = [];
    const deps = {
      now: NOW,
      write: async () => ({
        bubbles: ['Ada, Sat 9am is still $85. You pay them.'],
        attachLink: true,
      }),
      send: async (input: { dedupeKey: string }) => {
        sent.push(input.dedupeKey);
        return 'sent' as const;
      },
    };
    await runSignupApprovalClock(db.database, deps);
    await runSignupApprovalClock(db.database, deps);
    expect(sent.filter((key) => key.includes(seeded.offerId))).toHaveLength(1);
  });
});

describe('signup outcome after a tapback', () => {
  const REGISTER = 'http://127.0.0.1/register';
  const CHECKOUT = 'https://anc.ca.apm.activecommunities.com/exampleville/checkout';
  const LIVE = 'https://live.browser-use.com/s/fixture-live-view-token';

  function browserUseSays(overrides: Partial<BrowserUseSignupResult>): BrowserUseSignupResult {
    return {
      outcome: 'reached_checkout',
      detail: 'none',
      liveViewUrl: null,
      checkoutUrl: null,
      holdExpiresAt: null,
      cartTotalCents: null,
      confirmationNumber: null,
      opensAt: null,
      amountChargedCents: null,
      runId: 'run-fixture',
      sessionId: 'bu-session-fixture',
      costUsd: '0.0243',
      sessionCostUsd: null,
      browserId: null,
      seatsOpen: null,
      ...overrides,
    };
  }

  async function resetBrowserUseSpend(): Promise<void> {
    await db.database.update(schema.authorizedSignupOffers).set({ browserUseCostUsd: null });
    await db.database.delete(schema.browserUseSpend);
  }

  async function savedLogin(seeded: { familyId: string; parentUserId: string }): Promise<void> {
    await resetBrowserUseSpend();
    const stored = await storeProviderSession(db.database, {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      providerHost: '127.0.0.1',
      storageState: {
        cookies: [{ name: 'JSESSIONID', value: 'c', domain: '127.0.0.1' }],
      },
      capturedAt: new Date(NOW.getTime() - 60 * 60 * 1000),
    });
    expect(stored.ok).toBe(true);
  }

  async function offerRow(offerId: string) {
    const [offer] = await db.database
      .select()
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.id, offerId));
    if (!offer) throw new Error('offer missing');
    return offer;
  }

  it('sends the checkout link after a tapback, as its own bubble', async () => {
    vi.stubEnv('BROWSER_USE_SIGNUP_ENABLED', 'true');
    const seeded = await familyWithAsk();
    await savedLogin(seeded);
    const { transport, sent } = recordingTransport();
    const response = await considerSignupReaction(
      db.database,
      signal(seeded.phone, { messageId: seeded.askId, chatId: 'chat-checkout' }),
      NOW,
      {
        ...ports,
        transport,
        browserUseSignup: { run: async () => browserUseSays({ checkoutUrl: CHECKOUT }) },
      },
    );
    expect((await response?.json())?.result).toBe('reached_checkout');
    expect(sent.map((item) => item.body)).toContain(CHECKOUT);
    expect(sent.filter((item) => item.body === CHECKOUT)).toHaveLength(1);
    expect(sent.find((item) => item.body === CHECKOUT)?.chatId).toBe('chat-checkout');
    expect((await offerRow(seeded.offerId)).status).toBe('handed_back');
  });

  it('sends the full-class handback after a tapback and does not say it is filling the form', async () => {
    const seeded = await familyWithAsk();
    const moments: string[] = [];
    const announced: string[][] = [];
    const { transport, sent } = recordingTransport();
    const browser: SignupBrowser = {
      async open() {
        return {
          async snapshot() {
            return {
              href: REGISTER,
              captcha: false,
              confirmed: false,
              priceCents: [],
              formText: '',
              waitingRoom: false,
              controls: [
                {
                  name: 'session',
                  type: 'select',
                  required: true,
                  label: 'Session',
                  autocomplete: null,
                  options: [{ value: 'sat-9', label: 'Sat 9am', disabled: true }],
                },
              ],
            };
          },
          async fill() {},
          async select() {},
          async continue() {},
          async submit() {},
          async close() {},
        };
      },
    };
    const response = await considerSignupReaction(
      db.database,
      signal(seeded.phone, { messageId: seeded.askId }),
      NOW,
      {
        ...ports,
        transport,
        browser,
        approvalAsk: {
          write: async (facts) => {
            moments.push(facts.moment);
            return {
              bubbles: ["I'm filling in the form for Ada now."],
              attachLink: false,
            };
          },
        },
        announce: async (bubbles) => {
          announced.push([...bubbles]);
        },
      },
    );
    expect((await response?.json())?.result).toBe('session_full');
    expect(moments).not.toContain('starting');
    expect(announced).toEqual([]);
    expect(sent.map((item) => item.body)).toContain(REGISTER);
    expect(sent.some((item) => item.body.includes('filling'))).toBe(false);
  });

  it('offers the live browser on a private tapback and the checkout page on a group tapback', async () => {
    vi.stubEnv('BROWSER_USE_SIGNUP_ENABLED', 'true');
    const seeded = await familyWithAsk();
    await savedLogin(seeded);
    const { transport, sent } = recordingTransport();
    const outcomeWriter = echoOutcomeWriter();
    const response = await considerSignupReaction(
      db.database,
      signal(seeded.phone, { messageId: seeded.askId, chatId: 'chat-live', isGroup: null }),
      NOW,
      {
        ...ports,
        transport,
        outcomeWriter,
        browserUseSignup: {
          run: async () => browserUseSays({ liveViewUrl: LIVE, checkoutUrl: CHECKOUT }),
        },
      },
    );
    expect((await response?.json())?.result).toBe('reached_checkout');
    expect(outcomeWriter.facts[0]).toMatchObject({ link: LIVE, linkIs: 'live_browser' });
    expect(sent.map((item) => item.body)).toContain(LIVE);
    expect(sent.map((item) => item.body)).not.toContain(CHECKOUT);
    const inbound = await db.database
      .select({ inGroup: schema.channelMessages.inGroup })
      .from(schema.channelMessages)
      .where(
        and(
          eq(schema.channelMessages.familyId, seeded.familyId),
          eq(schema.channelMessages.direction, 'in'),
        ),
      );
    expect(inbound).toEqual([{ inGroup: false }]);

    const grouped = await familyWithAsk();
    await savedLogin(grouped);
    const groupWriter = echoOutcomeWriter();
    const group = await considerSignupReaction(
      db.database,
      signal(grouped.phone, { messageId: grouped.askId, chatId: 'chat-group', isGroup: true }),
      NOW,
      {
        ...ports,
        outcomeWriter: groupWriter,
        browserUseSignup: {
          run: async () => browserUseSays({ liveViewUrl: LIVE, checkoutUrl: CHECKOUT }),
        },
      },
    );
    expect((await group?.json())?.result).toBe('reached_checkout');
    expect(groupWriter.facts[0]).toMatchObject({ link: CHECKOUT, linkIs: 'registration_page' });
    const groupInbound = await db.database
      .select({ inGroup: schema.channelMessages.inGroup })
      .from(schema.channelMessages)
      .where(
        and(
          eq(schema.channelMessages.familyId, grouped.familyId),
          eq(schema.channelMessages.direction, 'in'),
        ),
      );
    expect(groupInbound).toEqual([{ inGroup: true }]);
  });

  it('a price change from $40 to $55 re-asks at $55, and a tapback on the old ask does not approve it', async () => {
    const seeded = await familyWithAsk({ priceCents: 5500, shownPriceCents: 4000 });
    const facts: SignupApprovalAskFacts[] = [];
    const { transport, sent } = recordingTransport();
    const response = await considerSignupReaction(
      db.database,
      signal(seeded.phone, { messageId: seeded.askId, chatId: 'chat-price' }),
      NOW,
      {
        ...ports,
        transport,
        approvalAsk: {
          write: async (input) => {
            facts.push(input);
            if (input.moment !== 'price_change') return null;
            return {
              bubbles: [
                'Saturday swim is $55.00 now.',
                'Want me to fill out the registration for Ada?',
              ],
              attachLink: true,
            };
          },
        },
      },
    );
    expect((await response?.json())?.result).toBe('price_change');
    expect(facts[0]).toMatchObject({ moment: 'price_change', shownPriceCents: 5500 });
    expect(sent.map((item) => item.body)).toEqual([
      'Saturday swim is $55.00 now.',
      'Want me to fill out the registration for Ada?',
      REGISTER,
    ]);
    const reasked = await offerRow(seeded.offerId);
    const textIds = sent
      .filter((item) => item.body !== REGISTER)
      .map((item) => item.providerMessageId);
    expect(reasked.status).toBe('pending');
    expect(reasked.shownPriceCents).toBe(5500);
    expect(reasked.proposedSessionId).toBe('sat-9');
    expect(reasked.askProviderMessageIds).toEqual(textIds);
    expect(reasked.askProviderMessageIds).not.toContain(seeded.askId);
    expect(reasked.approvedPriceCents).toBeNull();

    const old = await considerSignupReaction(
      db.database,
      signal(seeded.phone, { messageId: seeded.askId }),
      NOW,
      ports,
    );
    expect(old).toBeNull();
    expect((await offerRow(seeded.offerId)).status).toBe('pending');

    const again = await considerSignupReaction(
      db.database,
      signal(seeded.phone, { messageId: textIds[1] }),
      NOW,
      ports,
    );
    expect((await again?.json())?.result).toBe('browser_unavailable');
    const approved = await offerRow(seeded.offerId);
    expect(approved).toMatchObject({
      status: 'handed_back',
      childId: seeded.childId,
      proposedSessionId: 'sat-9',
      shownPriceCents: 5500,
      approvedPriceCents: 5500,
    });
  });

  it('a fee-only price change reopens at the new price, and the old ask cannot approve it', async () => {
    vi.stubEnv('BROWSER_USE_SIGNUP_ENABLED', 'true');
    const seeded = await familyWithAsk({ priceCents: 4000, shownPriceCents: 4000 });
    await savedLogin(seeded);
    const facts: SignupApprovalAskFacts[] = [];
    const { transport, sent } = recordingTransport();
    const response = await considerSignupReaction(
      db.database,
      signal(seeded.phone, { messageId: seeded.askId, chatId: 'chat-fee' }),
      NOW,
      {
        ...ports,
        transport,
        approvalAsk: {
          write: async (input) => {
            facts.push(input);
            if (input.moment !== 'price_change') return null;
            return {
              bubbles: [
                'Saturday swim is $55.00 now.',
                'Want me to fill out the registration for Ada?',
              ],
              attachLink: true,
            };
          },
        },
        browserUseSignup: {
          run: async () =>
            browserUseSays({
              outcome: 'needs_human',
              detail: 'price_change',
              cartTotalCents: null,
              fees: {
                session_cents: 5500,
                admin_cents: null,
                membership_cents: null,
                total_cents: 5500,
                billing_note: null,
              },
            }),
        },
      },
    );
    expect((await response?.json())?.result).toBe('price_change');
    expect(facts.map((item) => item.moment)).toEqual(['price_change']);
    expect(facts[0]).toMatchObject({ moment: 'price_change', shownPriceCents: 5500 });
    expect(sent.map((item) => item.body)).toEqual([
      'Saturday swim is $55.00 now.',
      'Want me to fill out the registration for Ada?',
      REGISTER,
    ]);
    const reasked = await offerRow(seeded.offerId);
    const textIds = sent
      .filter((item) => item.body !== REGISTER)
      .map((item) => item.providerMessageId);
    expect(reasked.status).toBe('pending');
    expect(reasked.shownPriceCents).toBe(5500);
    expect(reasked.proposedSessionId).toBe('sat-9');
    expect(reasked.sessions[0]?.priceCents).toBe(5500);
    expect(reasked.askProviderMessageIds).toEqual(textIds);
    expect(reasked.askProviderMessageIds).not.toContain(seeded.askId);
    expect(reasked.approvedPriceCents).toBeNull();

    const old = await considerSignupReaction(
      db.database,
      signal(seeded.phone, { messageId: seeded.askId }),
      NOW,
      ports,
    );
    expect(old).toBeNull();
    expect((await offerRow(seeded.offerId)).status).toBe('pending');

    vi.stubEnv('BROWSER_USE_SIGNUP_ENABLED', '');
    const again = await considerSignupReaction(
      db.database,
      signal(seeded.phone, { messageId: textIds[1] }),
      NOW,
      ports,
    );
    expect((await again?.json())?.result).toBe('browser_unavailable');
    const approved = await offerRow(seeded.offerId);
    expect(approved).toMatchObject({
      status: 'handed_back',
      childId: seeded.childId,
      proposedSessionId: 'sat-9',
      shownPriceCents: 5500,
      approvedPriceCents: 5500,
    });
  });

  it('a price change with no readable price is a handback, and the old ask does not approve it', async () => {
    vi.stubEnv('BROWSER_USE_SIGNUP_ENABLED', 'true');
    const seeded = await familyWithAsk({ priceCents: 4000, shownPriceCents: 4000 });
    await savedLogin(seeded);
    const seen: SignupOutcomeFacts[] = [];
    const moments: string[] = [];
    const { transport, sent } = recordingTransport();
    const handback = ['I could not read the new price.', REGISTER].join('\n\n');
    const response = await considerSignupReaction(
      db.database,
      signal(seeded.phone, { messageId: seeded.askId, chatId: 'chat-unread' }),
      NOW,
      {
        ...ports,
        transport,
        approvalAsk: {
          write: async (input) => {
            moments.push(input.moment);
            return null;
          },
        },
        outcomeWriter: {
          write: async (input) => {
            seen.push(input);
            return handback;
          },
        },
        browserUseSignup: {
          run: async () =>
            browserUseSays({
              outcome: 'needs_human',
              detail: 'price_change',
              cartTotalCents: null,
              fees: {
                session_cents: null,
                admin_cents: null,
                membership_cents: null,
                total_cents: null,
                billing_note: null,
              },
            }),
        },
      },
    );
    expect((await response?.json())?.result).toBe('needs_human');
    expect(moments).toEqual([]);
    expect(seen[0]).toMatchObject({
      outcome: 'needs_human',
      reason: 'price_change',
      priceUnread: true,
      link: REGISTER,
    });
    expect(seen[0]?.shownPriceCents).toBeUndefined();
    expect(sent.map((item) => item.body)).toEqual(['I could not read the new price.', REGISTER]);
    const offer = await offerRow(seeded.offerId);
    expect(offer.status).toBe('handed_back');
    expect(offer.shownPriceCents).toBe(4000);
    const old = await considerSignupReaction(
      db.database,
      signal(seeded.phone, { messageId: seeded.askId }),
      NOW,
      ports,
    );
    expect(old).toBeNull();
    expect((await offerRow(seeded.offerId)).status).toBe('handed_back');
  });

  it('a like on a later ask bubble approves, and a like on the link does not', async () => {
    const seeded = await familyWithAsk();
    const { transport, sent } = recordingTransport();
    const status = await deliverSignupBubbles(db.database, transport, {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      bubbles: [
        'Saturday swim for Ada is $85.',
        'Sat at 9.',
        'Want me to fill out the registration for Pip?',
      ],
      link: REGISTER,
      dedupeKey: `ask-${seeded.offerId}`,
      now: NOW,
      offerIds: [seeded.offerId],
      ask: true,
      replyIn: { chatId: 'chat-1', messageId: seeded.askId },
      inGroup: false,
    });
    expect(status).toBe('sent');
    const question = sent.find((item) => item.body.includes('Pip'));
    const link = sent.find((item) => item.body === REGISTER);
    if (!question || !link) throw new Error('ask bubbles missing');
    const offer = await offerRow(seeded.offerId);
    expect(offer.askProviderMessageIds).toEqual(
      sent.filter((item) => item.body !== REGISTER).map((item) => item.providerMessageId),
    );
    expect(offer.askProviderMessageIds).not.toContain(link.providerMessageId);

    const onLink = await considerSignupReaction(
      db.database,
      signal(seeded.phone, { messageId: link.providerMessageId }),
      NOW,
      ports,
    );
    expect(onLink).toBeNull();
    expect((await offerRow(seeded.offerId)).status).toBe('pending');

    const onQuestion = await considerSignupReaction(
      db.database,
      signal(seeded.phone, { messageId: question.providerMessageId }),
      NOW,
      ports,
    );
    expect((await onQuestion?.json())?.result).toBe('browser_unavailable');
    const approved = await offerRow(seeded.offerId);
    expect(approved.status).toBe('handed_back');
    expect(approved.childId).toBe(seeded.childId);
    expect(approved.proposedSessionId).toBe('sat-9');
    expect(approved.approvedPriceCents).toBe(8500);
  });
});
