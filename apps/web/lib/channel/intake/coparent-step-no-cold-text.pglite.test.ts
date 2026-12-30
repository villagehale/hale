import type { AgentClient } from '@hale/agent';
import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { splitBlankLineBubbles, splitSentencesToBubbles } from '~/lib/channel/blank-line-bubbles';
import { createAddThemYourselfVoice } from '~/lib/channel/caregiver/add-them-yourself';
import { productionChannelCoachPorts } from '~/lib/channel/coach/runtime';
import { sendConnectorConnectedText } from '~/lib/channel/connect/connected-notice';
import { readModelParentName } from '~/lib/channel/identity/call-name-voice';
import { type ChannelMessageReceivedJob, routeInboundText } from '~/lib/channel/inbound-route';
import { mintJoinInvite } from '~/lib/channel/join/invites';
import {
  createChatReplyTransport,
  createOutboundTransport,
} from '~/lib/channel/outbound-transport';
import { loadClaimShadowContext } from '~/lib/channel/reconcile/candidate-rows';
import { createClaimEnforcer } from '~/lib/channel/reconcile/claim-enforce';
import { loadReconcileView } from '~/lib/channel/reconcile/view';
import { createDisambiguationStore } from '~/lib/channel/router/disambiguation';
import { createReplyTransport } from '~/lib/channel/router/reply-transport';
import { type ChannelRouterDeps, routeChannelMessage } from '~/lib/channel/router/route';
import { darkSideTurn } from '~/lib/channel/router/side-turn.fixture';
import {
  auditSmokeAlarmClaim,
  auditTurnLedger,
  defaultHandlers,
  defaultOpenQuestionReader,
  loadInboundContext,
} from '~/lib/channel/router/wiring';
import { setSharedSpokenLineWriter } from '~/lib/channel/spoken-line';
import { threadProactiveMessage } from '~/lib/channel/thread';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { calendarOffersIdle } from '~/lib/integrations/calendar-offer-read';
import { FakeRateLimiter } from '~/lib/rate-limit/fake';
import { scriptedClaimKindReader } from '~/lib/testing/claim-kind-reader.fixture';
import { askWriter, yesNoReader } from '~/lib/testing/consent-double';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import { scriptedSpokenLineWriter } from '~/lib/testing/spoken-line.fixture';
import { structuredReply } from '~/lib/testing/structured-reply';
import {
  FakeExtractor,
  FakeIdentityAsk,
  FakeIntentReader,
  fakeNoOpenQuestions,
  fakeRadar,
  fakeSilentAnswerComposer,
} from './fakes';
import { createFriendVoiceComposer } from './friend-voice';
import type { IntakeDeps } from './machine';
import {
  type FirstTouchGiven,
  createSession,
  decodeIntakeForRecovery,
  loadOpenSession,
  saveSession,
} from './session';

/**
 * The onboarding co-parent step while ADD_COMMAND_NO_COLD_TEXT_ENABLED is on, through the
 * real inbound turn: the intake machine and, once the walk is closed, the router's
 * production handler chain. Only `fetch` and the model's client port are scripted: what
 * reaches the model (its system text, its facts, its tool) and what reaches Linq are real.
 *
 * Hale opens no group with someone who is not in the family, texts nobody first, and seats
 * nobody for being in a group with it, so the step offers only the join link on the Family
 * page.
 */

const FLAG = 'ADD_COMMAND_NO_COLD_TEXT_ENABLED';
const KEY = Buffer.alloc(32, 7).toString('base64');
const PARENT = '+14165550111';
const COPARENT = '+19055550182';
const COPARENT_DIGITS = /905\D?555\D?0182/;
const LINE = '+16475550100';
const LINE_SHOWN = /647\D*555\D*0100/;
const LINK_HOW = 'makes the join link there';
const CHAT = 'chat-parent-1';
const GROUP = 'chat-group-1';
const FAMILY_PAGE = 'https://app.example.com/family';
const OPS_WEBHOOK = 'https://ops.example.test/hook';
const NOW = new Date('2026-11-24T15:00:00.000Z');
/** Every way main's skill and facts say Hale opens the group itself. */
const HALE_STARTED =
  /starts a new one|start a new group|start a new iMessage|will start the group/i;
/** Any words that make adding Hale to a group a way in, in the facts or in the reply tool. */
const GROUP_WAY = /adds? (?:Hale|you) to|group they already have|\\?"existing\\?"|\\?"new\\?"/i;
/** The same, in a skill: main's group choice and its "the group is still to come". */
const GROUP_WAY_SKILL = /they add you to the family group|the group is still to come/i;
/** Main's words for what the step asks, as a rewrite is told it. */
const GROUP_ASK = 'ask whether a group chat with the other parent would help';
/** What the onboarding skills say of the co-parent item, and what replaces it with the flag on. */
const GROUP_ITEM = 'whether a group chat with the other parent would help';
const THE_RULES = 'You never text anyone first, and you cannot start, set up or create a group';
const LINK_ASK =
  "ask whether they would like the other parent in on the kids' plans, through the join link";
const OFFER =
  "I can't start one, and a group doesn't bring them in. Want to send the join link from your Family page?";
/** What a sent reply looks like once a bubble past about 80 characters is split. */
const asSent = (text: string): string[] => splitBlankLineBubbles(splitSentencesToBubbles(text, 80));
/** The in-thread walk sends the split. The older walk is one body. */
const sentAs = (text: string): string[] =>
  process.env.THREAD_ONBOARDING_V2_ENABLED === 'true' ? asSent(text) : [text];

type LinqPost = { path: string; to: string[] | null; text: string | null };
type WalkReply = Record<string, unknown> & { reply: string };
interface ModelCall {
  system: string;
  tool: string;
  payload: {
    step?: string;
    kind?: string;
    parentWords?: string;
    facts: {
      coparentJoin?: unknown;
      name?: string | null;
      link?: { how: string; below: string } | null;
      otherParent?: string;
      words?: string | null;
      answering?: { to: string; lastFromHale: string | null };
    };
    retry?: { draft: string; problem: string };
    known?: { coparent?: boolean };
    missing?: string[];
    next?: string | null;
    rejected?: unknown;
  };
}

let db: TestDb;
let posts: LinqPost[];
let pages: string[];
let calls: ModelCall[];
let jobs: ChannelMessageReceivedJob[];
let coachTurns: number;
let coachReply: string;
/** The invite tests used to rely on the regex floor. The stub reader names the invite. */
let enforceInviteClaims = false;
let sequence = 0;
let walkReplies: WalkReply[];
/** The last scripted walk reply, re-served when the only retry is the 80-character cap. */
let lastWalkReply: WalkReply | undefined;
/** The model's reading of whose number it is, and its own note on the Family page. */
let otherParent: boolean;
/** The model's reading of what the number is for, on the number door. Null leaves it out. */
let answersTheAsk: boolean | null;
let pagePointer: boolean | null;
/** How many drafts still to come offer a group, and say so. */
let groupDrafts: number;

const client: AgentClient = (() => {
  const respond = async (request: Record<string, unknown>) => {
    const messages = request.messages as { content: unknown }[];
    const content = messages[0]?.content;
    const text =
      typeof content === 'string' ? content : ((content as { text: string }[])[0]?.text ?? '{}');
    const call: ModelCall = {
      system: JSON.stringify(request.system),
      tool: JSON.stringify(request.tools ?? request.output_config),
      payload: JSON.parse(text),
    };
    calls.push(call);
    if (call.payload.kind === 'add_co_parent' || call.payload.kind === 'add_them_yourself') {
      const { name, link } = call.payload.facts;
      const pointsAtPage = pagePointer ?? (otherParent && link != null);
      const how = pointsAtPage
        ? ` Send ${name ?? 'them'} the join link from your Family page.`
        : ` So I can't add ${name ?? 'them'} from here.`;
      const offersGroup = groupDrafts > 0;
      if (offersGroup) groupDrafts -= 1;
      return structuredReply(request, 'reply', {
        otherParent,
        ...(call.payload.facts.answering && answersTheAsk !== null ? { answersTheAsk } : {}),
        pointsAtPage,
        offersGroup,
        reply: offersGroup
          ? `Add me to your group and ${name ?? 'they'} will be in.`
          : `I never text anyone first.${how}`,
      });
    }
    const problem = call.payload.retry?.problem ?? '';
    if (problem.includes('runs past about 80') && lastWalkReply) {
      return structuredReply(request, 'reply', {
        asks: lastWalkReply.reply.endsWith('?'),
        parentQuestion: false,
        connectorsOffered: [],
        joinPointer: null,
        claimsSaved: false,
        asksCount: lastWalkReply.reply.endsWith('?') ? 1 : 0,
        asksName: false,
        speaksAsParent: false,
        joinInProse: false,
        messageIsYes: false,
        messageOnlyName: null,
        questionBeforeList: false,
        ...lastWalkReply,
      });
    }
    const scripted = walkReplies.shift();
    if (!scripted) throw new Error('the walk asked the model for a reply the test did not script');
    lastWalkReply = scripted;
    return structuredReply(request, 'reply', {
      asks: scripted.reply.endsWith('?'),
      parentQuestion: false,
      connectorsOffered: [],
      joinPointer: null,
      claimsSaved: false,
      asksCount: scripted.reply.endsWith('?') ? 1 : 0,
      asksName: false,
      speaksAsParent: false,
      joinInProse: false,
      messageIsYes: false,
      messageOnlyName: null,
      questionBeforeList: false,
      ...scripted,
    });
  };
  return {
    messages: {
      create: respond,
      stream: (request: Record<string, unknown>) => ({ finalMessage: () => respond(request) }),
    },
  } as unknown as AgentClient;
})();

beforeAll(async () => {
  process.env.APP_ENCRYPTION_KEY = KEY;
  db = await createTestDb();
}, 120_000);

afterAll(async () => {
  await db.close();
});

beforeEach(() => {
  posts = [];
  pages = [];
  calls = [];
  jobs = [];
  coachTurns = 0;
  coachReply = 'coach reply';
  enforceInviteClaims = false;
  walkReplies = [];
  lastWalkReply = undefined;
  otherParent = true;
  answersTheAsk = true;
  pagePointer = null;
  groupDrafts = 0;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.stubEnv('APP_ENCRYPTION_KEY', KEY);
  vi.stubEnv('APP_URL', 'https://app.example.com');
  vi.stubEnv('F14_ENABLED', 'true');
  vi.stubEnv('JOIN_DOOR_MODEL_COPY_ENABLED', 'true');
  vi.stubEnv('FIRST_TOUCH_LADDER_ENABLED', 'on');
  vi.stubEnv('COLD_START_LADDER_ENABLED', 'true');
  vi.stubEnv('LINQ_GROUP_ONBOARDING_V2_ENABLED', 'true');
  vi.stubEnv('FRIEND_VOICE_MODEL_FIELDS_ENABLED', 'true');
  vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'true');
  // Pinned off: the length path under test retries once, then splits. The Kat
  // split would send the long reply on the first call.
  vi.stubEnv('INTAKE_KAT_WALK_ENABLED', 'false');
  vi.stubEnv('INTEREST_PASSPORT_ENABLED', '');
  vi.stubEnv('LINQ_API_KEY', 'linq_test_key_not_a_secret');
  vi.stubEnv('LINQ_FROM_E164', LINE);
  vi.stubEnv('VERCEL_ENV', 'production');
  vi.stubEnv('OPS_SLACK_WEBHOOK_URL', OPS_WEBHOOK);
  vi.stubEnv(FLAG, 'true');
  for (const level of ['info', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation(() => {});
  }
  setSharedSpokenLineWriter(scriptedSpokenLineWriter);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      const href = String(url);
      if (href === OPS_WEBHOOK) {
        pages.push((JSON.parse(String(init?.body)) as { text: string }).text);
        return new Response('ok', { status: 200 });
      }
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      const message = body.message as { parts?: Array<{ value?: string }> } | undefined;
      const path = new URL(href).pathname.replace(/^.*\/v3/, '');
      posts.push({
        path,
        to: Array.isArray(body.to) ? (body.to as string[]) : null,
        text: message?.parts?.[0]?.value ?? null,
      });
      const id = `out-${posts.length}`;
      return Response.json(
        path === '/chats'
          ? { chat: { id: `chat-new-${posts.length}`, message: { id } } }
          : { message: { id } },
      );
    }),
  );
});

afterEach(async () => {
  // Whatever a case asked, with the flag on nothing the model read makes a group a way in.
  if (process.env[FLAG] === 'true') {
    for (const call of calls.filter((each) => each.payload.kind !== 'add_them_yourself')) {
      expect(JSON.stringify(call.payload.facts) + call.tool).not.toMatch(GROUP_WAY);
      expect(call.system).not.toMatch(GROUP_WAY_SKILL);
      expect(call.payload.retry?.problem ?? '').not.toMatch(/group chat|adds? (?:Hale|you) to/i);
      if (call.system.includes(GROUP_ITEM)) expect(call.system).toContain(THE_RULES);
    }
    expect(JSON.stringify(posts)).not.toMatch(LINE_SHOWN);
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  process.env.APP_ENCRYPTION_KEY = KEY;
  await db.exec(
    'truncate table families, users, sms_intake_sessions, sms_intake_turn_claims, rate_limits cascade',
  );
});

type Walk = 'in_thread' | 'older' | 'ladder';
type Pipe = 'imessage' | 'sms';

const ANSWERED: FirstTouchGiven = {
  parentName: 'Ana',
  activityPick: null,
  connectCalendar: false,
  connectGmail: false,
  connectGoogle: false,
  nameDeclined: false,
  kidsNamesDeclined: false,
  calendarLater: false,
  gmailLater: false,
  scheduleDone: true,
  scheduled: [],
  activitiesNone: true,
  coparentGroup: null,
  coparentGroupMode: null,
};

/** What main's live code stored for a yes: to their own group, to one Hale starts, to neither. */
const GROUP_PICKS = {
  existing: { coparentGroup: true, coparentGroupMode: 'existing' },
  new: { coparentGroup: true, coparentGroupMode: 'new' },
  plain: { coparentGroup: true, coparentGroupMode: null },
} as const;
const TOLD_HALE_STARTS_IT = GROUP_PICKS.new;

/** A family whose walk has every answer but the co-parent's. */
async function atTheCoparentStep(
  walk: Walk,
  given: Partial<FirstTouchGiven> = {},
  closed = false,
): Promise<{ familyId: string; parentUserId: string }> {
  vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', walk === 'in_thread' ? 'true' : '');
  const seeded = await seedFamily(db.database, 'Ana + kids');
  await db.database
    .update(schema.users)
    .set({ name: 'Ana' })
    .where(eq(schema.users.id, seeded.parentUserId));
  await db.database.insert(schema.parentChannels).values({
    userId: seeded.parentUserId,
    familyId: seeded.familyId,
    kind: 'sms',
    phoneE164Encrypted: encryptString(PARENT),
    phoneE164Hash: phoneBlindIndex(PARENT),
    verifiedAt: NOW,
  });
  await db.database.insert(schema.channelMessages).values({
    familyId: seeded.familyId,
    parentUserId: seeded.parentUserId,
    channel: 'imessage',
    direction: 'out',
    category: 'reply',
    providerMessageId: 'earlier-reply',
    providerChatId: CHAT,
    status: 'delivered',
    sentAt: new Date(NOW.getTime() - 60_000),
    createdAt: new Date(NOW.getTime() - 60_000),
  });
  const session = await createSession(db.database, {
    phoneE164: PARENT,
    state: walk === 'ladder' ? 'awaiting_ladder' : 'awaiting_cold_start',
    sourceCode: null,
  });
  await saveSession(
    db.database,
    session,
    {
      familyId: seeded.familyId,
      userId: seeded.parentUserId,
      collected: {
        children: [{ name: 'Robin', ageMonths: 60, agePrecision: 'years' }],
        postalCode: null,
      },
      ladderNext: walk === 'ladder' ? 'coparent' : null,
      ladderLanguage: 'en',
      transcript: [
        {
          direction: 'out',
          body: 'Would you like the other parent in on this?',
          providerId: 'earlier-reply',
          at: new Date(NOW.getTime() - 60_000).toISOString(),
          asked: true,
        },
      ],
      firstTouch: {
        language: 'en',
        place: null,
        locationRequest: null,
        given: { ...ANSWERED, placeDeclined: true, ...given },
        coldStart: {
          step: 'follow',
          group: false,
          findBody: '',
          activity: null,
          day: null,
          nameLineSent: true,
          signupDateKnown: false,
          signupAsked: false,
          calendarAsked: true,
          emailAsked: true,
          schoolMentioned: false,
          findDelivered: true,
        },
      },
      ...(closed ? { state: 'complete' as const, closedAt: NOW } : {}),
    },
    NOW,
  );
  return seeded;
}

async function seatACoParent(familyId: string): Promise<void> {
  const [user] = await db.database
    .insert(schema.users)
    .values({ externalAuthId: 'sms:other-parent', name: 'Lee' })
    .returning({ id: schema.users.id });
  await db.database
    .insert(schema.familyMembers)
    .values({ familyId, userId: user?.id as string, role: 'co_parent' });
}

/** The parent added Hale to a group, and the family claimed it. */
async function claimTheGroup(familyId: string): Promise<void> {
  await db.database
    .update(schema.families)
    .set({ linqGroupChatId: GROUP })
    .where(eq(schema.families.id, familyId));
}

const linkTold = () => calls.at(-1)?.payload.facts.link;
const joinTold = (call = calls.at(-1)) =>
  call?.payload.facts.coparentJoin as { how: string; below: string } | null | undefined;
/** The production coach's own context for this parent's turn. */
async function coachContext(inGroup = false, pipe: 'imessage' | 'sms' = 'imessage') {
  const [seat] = await db.database
    .select()
    .from(schema.familyMembers)
    .where(eq(schema.familyMembers.role, 'primary_parent'));
  await db.database
    .delete(schema.channelMessages)
    .where(eq(schema.channelMessages.body, 'our group'));
  await db.database.insert(schema.channelMessages).values({
    familyId: seat?.familyId as string,
    parentUserId: seat?.userId as string,
    channel: pipe,
    direction: 'in',
    category: 'reply',
    providerChatId: pipe === 'imessage' ? CHAT : null,
    status: 'delivered',
    body: 'our group',
    createdAt: new Date(),
  });
  return productionChannelCoachPorts(db.database).loadContext({
    familyId: seat?.familyId as string,
    question: 'our group',
    intent: null,
    focusedChildId: null,
    transcript: [],
    sourceNote: null,
    readerUserId: seat?.userId as string,
    inGroup,
  });
}
const coachTold = async (...turn: Parameters<typeof coachContext>) =>
  (await coachContext(...turn)).coparentJoin;
const IS_THE_LINK = { how: expect.stringContaining(LINK_HOW), below: expect.any(String) };
/** A turn that can say how the link works and puts no page under its reply. */
const IS_THE_WAY = { how: expect.stringContaining(LINK_HOW) };
const closeTheWalk = () =>
  db.database.update(schema.smsIntakeSessions).set({ state: 'complete', closedAt: NOW });

/** The in-thread walk one item earlier: the Google answer is open. */
async function atTheGoogleStep(given: Partial<FirstTouchGiven>, cardSent: boolean) {
  const seeded = await atTheCoparentStep('in_thread', { ...given, connectGoogle: null });
  const session = await loadOpenSession(db.database, PARENT);
  const coldStart = session?.firstTouch?.coldStart;
  if (!session?.firstTouch || !coldStart) throw new Error('the walk was not seeded');
  await saveSession(
    db.database,
    session,
    {
      firstTouch: { ...session.firstTouch, coldStart: { ...coldStart, googleOffered: cardSent } },
    },
    NOW,
  );
  return seeded;
}

/** The walk with the map's schedule open too, and whatever else `given` reopens. */
async function atAnEarlierStep(walk: 'in_thread' | 'older', given: Partial<FirstTouchGiven>) {
  const seeded = await atTheCoparentStep(walk, { ...given, scheduleDone: false });
  if (given.parentName === null) {
    await db.database
      .update(schema.users)
      .set({ name: null })
      .where(eq(schema.users.id, seeded.parentUserId));
  }
  const session = await loadOpenSession(db.database, PARENT);
  const coldStart = session?.firstTouch?.coldStart;
  if (!session?.firstTouch || !coldStart) throw new Error('the walk was not seeded');
  await saveSession(
    db.database,
    session,
    {
      firstTouch: {
        ...session.firstTouch,
        coldStart: { ...coldStart, findBody: '1. Swim at the pool', googleOffered: true },
      },
    },
    NOW,
  );
  return seeded;
}

const saysInTheGroup = (body: string, chatId = GROUP) =>
  says(body, PARENT, 'imessage', chatId, 'iMessage', true);

function intakeDeps(pipe: Pipe, chatId: string): IntakeDeps {
  return {
    transport:
      pipe === 'imessage'
        ? createChatReplyTransport({ chatId, replyToMessageId: null })
        : createOutboundTransport(),
    threadMessage: threadProactiveMessage,
    openQuestions: fakeNoOpenQuestions,
    extractor: new FakeExtractor([{ children: [], postalCode: null }]),
    intentReader: new FakeIntentReader([
      { intent: 'assent', verbatim: 'yes', interpretation: 'plain yes' },
    ]),
    radar: fakeRadar,
    answerComposer: fakeSilentAnswerComposer,
    friendVoice: createFriendVoiceComposer(client),
    identityAsk: new FakeIdentityAsk(),
    limiter: new FakeRateLimiter(() => NOW.getTime()),
    consent: yesNoReader(),
    consentAsk: askWriter(),
    addThemYourself: createAddThemYourselfVoice(() => client),
    now: NOW,
  } as IntakeDeps;
}

function routerDeps(): ChannelRouterDeps {
  return {
    database: db.database,
    loadContext: loadInboundContext,
    transport: createReplyTransport({ phone: createOutboundTransport() }),
    handlers: defaultHandlers({
      consent: yesNoReader(),
      ask: askWriter(),
      addThemYourself: createAddThemYourselfVoice(() => client),
    }),
    questions: defaultOpenQuestionReader(),
    offDomain: { consider: async () => ({ status: 'in_domain', fallback: null }) },
    coach: {
      async respond() {
        coachTurns += 1;
        return { reply: coachReply, planOffer: null, activityPromise: null, spotWatch: null };
      },
    },
    smokeAlarm: auditSmokeAlarmClaim(db.database),
    turns: auditTurnLedger(db.database),
    burst: { plan: async () => ({ kind: 'lone', waitedMs: 0, why: 'flag_off' }) },
    sideTurn: darkSideTurn(),
    apology: { compose: async () => ({ status: 'composed', reply: 'sorry' }) },
    sendParentReaction: async () => ({ status: 'sent' }),
    floodLine: { compose: async () => ({ status: 'composed', line: 'busy' }) },
    recordPlanOffer: async () => ({ status: 'recorded' }),
    recordCapabilityNotes: async () => ({ status: 'recorded', declined: 0, corrected: 0 }),
    recordActivityPromise: async () => ({
      status: 'recorded',
      commitmentId: '77777777-7777-4777-8777-777777777777',
    }),
    replyResolver: { read: async () => ({ status: 'unresolved', reason: 'no_target' }) },
    calendarOffers: calendarOffersIdle,
    weekdayCareReader: { read: async () => ({ status: 'nothing_stated' as const }) },
    schoolBreakReplyReader: { read: async () => ({ status: 'nothing_stated' as const }) },
    recordSchoolBreak: async () => {},
    disambiguation: createDisambiguationStore(),
    reconcileView: loadReconcileView,
    claimShadow: { coachTurn: () => 'off', sweep: () => 'off', dispatch: () => 'off' },
    claimEnforcer: enforceInviteClaims
      ? createClaimEnforcer({
          enforces: () => true,
          reader: scriptedClaimKindReader,
          loadContext: loadClaimShadowContext,
        })
      : {
          enforces: () => false,
          read: async () => {
            throw new Error('the claim reader is not enforced here');
          },
        },
    recordStatedState: async () => ({ status: 'nothing_stated' }),
    weekdayCareAnswerTarget: async () => ({ status: 'no_open_ask' as const }),
    searchWeekdays: async () => ({ status: 'abstain' as const, reason: 'not_configured' }),
    recordWeekdayCare: async (_db, input) => ({
      status: 'recorded' as const,
      care: input.care,
      providerNamed: input.provider !== null,
    }),
    recordRegistrationWatch: async () => ({ status: 'recorded' }),
    armWatchedSpot: async () => ({ status: 'armed', spotId: 'spot-1' }),
    dispatchDeepResearch: async () => ({ status: 'enqueued' }),
    limiter: new FakeRateLimiter(() => NOW.getTime()),
    now: () => NOW,
    log: { info: () => {}, warn: () => {}, error: () => {} },
  };
}

/** One text through the real door, and through the router when the door hands it on. */
async function says(
  body: string,
  from = PARENT,
  pipe: Pipe = 'imessage',
  chatId = CHAT,
  service: 'iMessage' | 'SMS' = 'iMessage',
  isGroup = false,
): Promise<{ outcome: unknown; texts: LinqPost[]; handler: string | null }> {
  sequence += 1;
  const before = posts.length;
  const outcome = await routeInboundText(
    {
      database: db.database,
      intake: () => intakeDeps(pipe, chatId),
      enqueue: async (job) => {
        jobs.push(job);
      },
      log: { info: () => {}, warn: () => {}, error: () => {} },
      countOutcome: async () => {},
      now: () => NOW,
    },
    {
      from,
      body,
      providerId: `in-${sequence}`,
      receivedAt: NOW,
      transport: pipe,
      ...(pipe === 'imessage' ? { chatId, isGroup, service } : {}),
    },
  );
  const job = jobs.shift();
  const routed = job ? await routeChannelMessage(routerDeps(), job) : null;
  return {
    outcome,
    texts: posts.slice(before).filter((post) => post.text !== null),
    handler: routed && 'handler' in routed ? (routed.handler ?? null) : null,
  };
}

const toTheCoParent = () =>
  posts.filter(
    (post) => post.to?.includes(COPARENT) === true || COPARENT_DIGITS.test(post.text ?? ''),
  );
const opened = () => posts.filter((post) => post.path === '/chats');
const stepStillOpen = async () =>
  (await loadOpenSession(db.database, PARENT))?.firstTouch?.given?.coparentGroup ?? null;
const everythingTheModelSaw = () => JSON.stringify(calls);

async function connectLands({
  walk = 'older',
  service = null,
  given = {},
}: {
  walk?: 'in_thread' | 'older';
  service?: 'iMessage' | 'SMS' | 'RCS' | null;
  given?: Partial<FirstTouchGiven>;
} = {}) {
  const { familyId, parentUserId } = await atTheCoparentStep(walk, given);
  await db.database.insert(schema.channelMessages).values({
    familyId,
    parentUserId,
    channel: 'imessage',
    direction: 'in',
    category: 'reply',
    providerMessageId: 'earlier-text',
    providerChatId: CHAT,
    providerService: service,
    inGroup: false,
    status: 'delivered',
    body: 'ok',
    createdAt: NOW,
  });
  walkReplies = [
    { reply: 'Your calendar is in.', connectorsOffered: ['calendar'] },
    { reply: 'Would you like the other parent in on this?' },
  ];
  const bound = createChatReplyTransport({ chatId: CHAT, replyToMessageId: null });
  await sendConnectorConnectedText(
    db.database,
    {
      familyId,
      parentUserId,
      provider: walk === 'in_thread' ? 'google' : 'gcal',
      fromBundle: walk === 'in_thread',
      connectId: '88888888-8888-4888-8888-888888888888',
      now: NOW,
    },
    {
      transport: createOutboundTransport(),
      imessage: async ({ body }) => bound.send({ to: PARENT, body }),
      threadMessage: threadProactiveMessage,
      friendVoice: createFriendVoiceComposer(client),
    },
  );
  return calls.find((call) => call.payload.step === 'coparent');
}

const BELOW = { joinPointer: 'below', asksCount: 1, asks: true };
const PICK = {
  reply: 'Your Family page is below, send the other parent the join link from there.',
  coparentGroup: true,
  coparentGroupMode: 'link',
  joinPointer: 'below',
};

describe('the co-parent step, flag on', () => {
  for (const walk of ['in_thread', 'older', 'ladder'] as const) {
    it(`${walk} walk: the model is told only of the join link, and never a Hale-started group`, async () => {
      await atTheCoparentStep(walk);
      walkReplies = [
        {
          reply: 'Would you like the other parent in on this, with the join link?',
          joinPointer: walk === 'ladder' ? 'below' : null,
        },
      ];

      await says('what is next');

      expect(calls.map((call) => call.payload.step)).toEqual(['coparent']);
      expect(everythingTheModelSaw()).not.toMatch(HALE_STARTED);
      expect(JSON.stringify(calls[0]?.payload.facts) + calls[0]?.tool).not.toMatch(GROUP_WAY);
      expect(joinTold()).toEqual(IS_THE_LINK);
      expect(joinTold()?.how).toContain('joins this family');
    });

    it(`positive control, ${walk} walk, flag off: the model is told Hale starts a new group`, async () => {
      vi.stubEnv(FLAG, '');
      await atTheCoparentStep(walk);
      walkReplies = [{ reply: 'Would a group chat with the other parent help?' }];

      await says('what is next');

      expect(calls[0]?.payload.facts.coparentJoin).toMatchObject({
        how: expect.stringContaining('Hale starts a new one'),
      });
      expect(calls[0]?.system).toMatch(HALE_STARTED);
      expect(JSON.stringify(calls[0]?.payload.facts)).toMatch(GROUP_WAY);
      expect(calls[0]?.tool).toMatch(GROUP_WAY);
      expect(calls[0]?.system).toMatch(GROUP_WAY_SKILL);
    });
  }

  it('the ladder ask closes the walk, so the Family page goes under it', async () => {
    await atTheCoparentStep('ladder');
    walkReplies = [{ ...BELOW, reply: 'Would you like them in on this? Your page is below.' }];

    await says('ok');

    expect(joinTold()?.below).toBe('the Family page, on its own line under this reply');
    expect(JSON.stringify(posts)).toContain(FAMILY_PAGE);
  });

  it('the ladder step with their group claimed: the page goes under the reply only when they want the link', async () => {
    const { familyId } = await atTheCoparentStep('ladder');
    await claimTheGroup(familyId);
    walkReplies = [PICK];

    await says('the join link please');

    expect(calls.map((call) => call.payload.step)).toEqual(['ack']);
    expect(JSON.stringify(posts)).toContain(FAMILY_PAGE);
  });

  it("a green bubble carries the link in the parent's own chat, so it is offered there too", async () => {
    await atTheCoparentStep('in_thread');
    walkReplies = [{ reply: 'Would you like the join link for the other parent?' }];

    await says('what is next', PARENT, 'imessage', CHAT, 'SMS');

    expect(joinTold()).toEqual(IS_THE_LINK);
  });

  const CLOSED: [string, Walk[], (familyId: string) => Promise<void> | void, Pipe][] = [
    ['a pipe that drops links', ['in_thread', 'older', 'ladder'], () => {}, 'sms'],
    ['a filled seat', ['in_thread', 'older', 'ladder'], seatACoParent, 'imessage'],
    [
      'the passport screen',
      ['in_thread', 'older', 'ladder'],
      () => {
        vi.stubEnv('INTEREST_PASSPORT_ENABLED', 'true');
      },
      'imessage',
    ],
    ["the family's own group", ['in_thread', 'older', 'ladder'], claimTheGroup, 'imessage'],
  ];
  for (const [why, walks, close, pipe] of CLOSED) {
    for (const walk of walks) {
      it(`${walk} walk, ${why}: the step is not asked, the text is answered and the walk closes`, async () => {
        const { familyId } = await atTheCoparentStep(walk);
        await close(familyId);
        walkReplies = [{ reply: "I'll take it from here." }];

        const { texts } = await says('what is next', PARENT, pipe);

        expect(texts.map((post) => post.text)).toEqual(["I'll take it from here."]);
        expect(calls.map((call) => call.payload.step)).toEqual(['ack']);
        for (const call of calls) expect(call.system).toContain('say only that you cannot add');
        expect(JSON.stringify(posts)).not.toContain(FAMILY_PAGE);
        expect(await loadOpenSession(db.database, PARENT)).toBeNull();
      });
    }
  }

  for (const [why, , close, pipe] of CLOSED.slice(0, 3)) {
    it(`${why}, another item open, and they ask to bring the other parent in: no way in the facts, and the rules`, async () => {
      const { familyId } = await atTheGoogleStep({}, true);
      await close(familyId);
      const reply = "I can't add them from here. Want me to connect your Gmail and calendar?";
      walkReplies = [{ reply, connectorsOffered: ['gmail', 'calendar'] }];

      const { texts } = await says('can you add Sam to this?', PARENT, pipe);

      expect(joinTold()).toBeNull();
      expect(calls[0]?.system).toContain('say only that you cannot add them from here');
      expect(texts.map((post) => post.text)).toEqual([reply]);
    });
  }
});

describe('the ask Hale sends itself after a connect', () => {
  for (const walk of ['in_thread', 'older'] as const) {
    for (const service of ['iMessage', 'SMS', 'RCS'] as const) {
      it(`${walk} walk, a chat Linq carries as ${service}: offers only the join link`, async () => {
        const ask = await connectLands({ walk, service });

        expect(joinTold(ask)).toEqual(IS_THE_LINK);
        expect(JSON.stringify(ask)).not.toMatch(HALE_STARTED);
      });
    }
  }

  it('a yes to a group from before is not an answer: the ask still goes out, with the link', async () => {
    const ask = await connectLands({ given: GROUP_PICKS.existing });

    expect(joinTold(ask)).toEqual(IS_THE_LINK);
  });

  it('positive control, flag off: the same ask carries the Hale-started group', async () => {
    vi.stubEnv(FLAG, '');

    const ask = await connectLands();

    expect(ask?.system).toMatch(HALE_STARTED);
  });
});

describe('a parent who asks Hale to start a group, flag on', () => {
  const ASK = 'can you start a new group with me and Sam?';

  for (const walk of ['in_thread', 'older'] as const) {
    it(`${walk} walk: gets the honest reply, no group is opened, and the step stays open`, async () => {
      await atTheCoparentStep(walk);
      walkReplies = [{ reply: OFFER, coparentGroup: true, coparentGroupMode: null }];

      const { outcome, texts } = await says(ASK);

      expect(outcome).toBe('intake');
      expect(texts.map((post) => [post.path, post.text])).toEqual(
        sentAs(OFFER).map((text) => [`/chats/${CHAT}/messages`, text]),
      );
      expect(opened()).toEqual([]);
      expect(await stepStillOpen()).toBeNull();
      expect(await loadOpenSession(db.database, PARENT)).not.toBeNull();
    });

    it(`${walk} walk: a draft that promises the group is not sent, and the rewrite is`, async () => {
      await atTheCoparentStep(walk);
      walkReplies = [
        {
          reply: "Sure, I'll start the group with you and Sam.",
          coparentGroup: true,
          joinPointer: 'hale_starts',
          messageIsYes: true,
        },
        { reply: OFFER },
      ];

      const { texts } = await says(ASK);

      expect(texts.map((post) => post.text)).toEqual(sentAs(OFFER));
      expect(calls[1]?.payload.retry?.problem).toContain('cannot start');
      expect(calls[1]?.payload.retry?.problem).toContain(`This message should ${LINK_ASK}.`);
      expect(opened()).toEqual([]);
    });

    const TWO_QUESTIONS = { reply: 'Would that help? Who is it?', asksCount: 2 };

    it(`${walk} walk: a draft that asks two things is told to ask about the join link`, async () => {
      await atTheCoparentStep(walk);
      walkReplies = [TWO_QUESTIONS, { reply: OFFER }];

      const { texts } = await says(ASK);

      expect(calls[1]?.payload.retry?.problem).toBe(
        `Exactly one question: ${LINK_ASK}. Never ask for something already known. This message should ${LINK_ASK}.`,
      );
      expect(texts.map((post) => post.text)).toEqual(sentAs(OFFER));
    });

    it(`positive control, ${walk} walk, flag off: the same draft is told main's ask`, async () => {
      vi.stubEnv(FLAG, '');
      await atTheCoparentStep(walk);
      walkReplies = [TWO_QUESTIONS, { reply: 'Would a group chat with them help?' }];

      await says(ASK);

      expect(calls[1]?.payload.retry?.problem).toBe(
        `Exactly one question: ${GROUP_ASK}. Never ask for something already known. This message should ${GROUP_ASK}.`,
      );
    });
  }

  it('two drafts that promise it send nothing and page #ops', async () => {
    await atTheCoparentStep('in_thread');
    const promise = {
      reply: "I'll start the group with you both, is that right?",
      joinPointer: 'hale_starts',
    };
    walkReplies = [promise, promise];

    const { texts } = await says(ASK);

    expect(texts).toEqual([]);
    expect(pages.join('\n')).toContain('onboarding friend voice unsent step=coparent');
  });

  it('positive control, flag off: the same choice is stored as a new group', async () => {
    vi.stubEnv(FLAG, '');
    await atTheCoparentStep('in_thread');
    walkReplies = [
      { reply: "I'll start the group.", coparentGroup: true, coparentGroupMode: 'new' },
    ];

    await says(ASK);

    const audits = await db.database
      .select({ action: schema.auditLog.actionTaken })
      .from(schema.auditLog);
    expect(audits.map((row) => row.action)).toContain('linq_group_held');
  });
});

describe('what the parent picked, flag on', () => {
  it('the join link: the Family page goes to the parent and the step closes', async () => {
    await atTheCoparentStep('in_thread');
    walkReplies = [PICK];

    await says('the link please');

    expect(JSON.stringify(posts)).toContain(FAMILY_PAGE);
    expect(opened()).toEqual([]);
    expect(await loadOpenSession(db.database, PARENT)).toBeNull();
  });

  // However the model marks it: the enum is not enforced on the wire.
  for (const walk of ['in_thread', 'older'] as const) {
    for (const [body, mode] of [
      ['our group', 'existing'],
      ['our group', null],
      ['notre groupe', 'existing'],
      ['我们的群', 'existing'],
      ['you start one', 'new'],
      ['sounds good', null],
    ] as const) {
      it(`${walk} walk, ${JSON.stringify(body)} marked ${mode}: nothing is stored, no line goes, and the step stays open with the link`, async () => {
        await atTheCoparentStep(walk);
        walkReplies = [
          { reply: OFFER, coparentGroup: true, coparentGroupMode: mode, messageIsYes: true },
          { reply: OFFER },
        ];

        const { texts } = await says(body);

        expect(texts.map((post) => post.text)).toEqual(sentAs(OFFER));
        expect(calls).toHaveLength(walk === 'in_thread' ? 2 : 1);
        const given = (await loadOpenSession(db.database, PARENT))?.firstTouch?.given;
        expect([given?.coparentGroup, given?.coparentGroupMode]).toEqual([undefined, undefined]);
        await says('ok');
        expect(calls.at(-1)?.payload.step).toBe('coparent');
        expect(joinTold()).toEqual(IS_THE_LINK);
      });
    }
  }

  it('a draft that says a group brings them in is marked by the model and not sent, and the rewrite is', async () => {
    await atTheCoparentStep('in_thread');
    walkReplies = [
      { reply: "Add me to your group and they're in.", joinPointer: 'hale_starts' },
      { reply: OFFER },
    ];

    const { texts } = await says('our group');

    expect(texts.map((post) => post.text)).toEqual(sentAs(OFFER));
    expect(calls[1]?.payload.retry?.problem).toContain(
      'Adding you to a group does not bring the other parent in',
    );
  });

  it("a draft that writes Hale's number for them to add is not sent", async () => {
    await atTheCoparentStep('in_thread');
    walkReplies = [{ reply: 'Put +1 647-555-0100 in your group?' }, { reply: OFFER }];

    const { texts } = await says('our group');

    expect(texts.map((post) => post.text)).toEqual(sentAs(OFFER));
  });

  it('a no closes the step', async () => {
    await atTheCoparentStep('in_thread');
    walkReplies = [{ reply: 'No problem.', coparentGroup: false }];

    await says('no thanks');

    expect(await loadOpenSession(db.database, PARENT)).toBeNull();
  });
});

describe('a yes to a group main stored before this, flag on', () => {
  for (const [name, pick] of Object.entries(GROUP_PICKS)) {
    for (const walk of ['in_thread', 'older'] as const) {
      it(`${name}, ${walk} walk still open: the step is asked with the link, and the link closes it`, async () => {
        await atTheCoparentStep(walk, pick);
        walkReplies = [{ reply: 'Would you like the join link for the other parent?' }, PICK];

        await says('ok');

        expect(calls[0]?.payload.step).toBe('coparent');
        expect(joinTold()).toEqual(IS_THE_LINK);
        expect(calls[0]?.payload.facts).not.toHaveProperty('householdGroup');
        await says('the link please');
        expect(JSON.stringify(posts)).toContain(FAMILY_PAGE);
        expect(await loadOpenSession(db.database, PARENT)).toBeNull();
      });
    }

    it(`positive control, ${name}, flag off: the stored yes is the answer, as today`, async () => {
      vi.stubEnv(FLAG, '');
      await atTheCoparentStep('in_thread', pick);
      walkReplies = [{ reply: "I'll take it from here." }];

      await says('ok');

      expect(calls[0]?.payload.step).not.toBe('coparent');
      expect(calls[0]?.payload.facts).toHaveProperty('householdGroup', 'pending');
      expect(await loadOpenSession(db.database, PARENT)).toBeNull();
      expect(await coachContext()).toHaveProperty('householdGroup', 'pending');
      expect(await coachTold()).toBeUndefined();
    });

    it(`${name}, the walk closed: the coach has no group to come, and the link in words`, async () => {
      const { familyId } = await atTheCoparentStep('in_thread', pick, true);

      expect(await coachContext()).not.toHaveProperty('householdGroup');
      expect(await coachTold()).toEqual({
        how: expect.stringContaining(LINK_HOW),
      });
      vi.stubEnv('INTEREST_PASSPORT_ENABLED', 'true');
      expect(await coachTold()).toBeNull();
      await seatACoParent(familyId);
      expect(await coachTold()).toBeUndefined();
    });
  }

  it('a family Hale is in the group of, with nobody in the seat: the coach has the link', async () => {
    const { familyId } = await atTheCoparentStep('in_thread', {}, true);
    expect(await coachTold()).toBeUndefined();

    await claimTheGroup(familyId);

    expect(await coachTold()).toEqual({
      how: expect.stringContaining(LINK_HOW),
    });
  });

  for (const walk of ['in_thread', 'ladder'] as const) {
    it(`asked on the ${walk} walk, and it closed: the coach has the link while the ask is fresh`, async () => {
      await atTheCoparentStep(walk);
      walkReplies = [
        {
          reply: 'Would you like the join link for the other parent?',
          joinPointer: walk === 'ladder' ? 'below' : null,
        },
      ];
      await says('what is next');
      await closeTheWalk();

      expect(await coachTold()).toEqual({ how: expect.stringContaining(LINK_HOW) });
      expect(await coachTold(true)).toBeUndefined();
      expect(await coachTold(false, 'sms')).toBeNull();
      vi.setSystemTime(NOW.getTime() + 73 * 3_600_000);
      expect(await coachTold()).toBeUndefined();
    });
  }

  it('the link picked with no ask on record, or a no: the coach has nothing of it', async () => {
    for (const given of [
      { coparentGroup: true, coparentGroupMode: 'link' },
      { coparentGroup: false },
    ] as const) {
      await atTheCoparentStep('in_thread', given, true);

      expect(await coachTold()).toBeUndefined();
      await db.exec('truncate table families, users, sms_intake_sessions cascade');
    }
  });
});

describe('the parent adds Hale to a group on their own, flag on', () => {
  for (const [walk, given] of [
    ['in_thread', {}],
    ['older', {}],
    ['in_thread', GROUP_PICKS.existing],
    ['in_thread', GROUP_PICKS.new],
  ] as const) {
    it(`${walk} walk, ${JSON.stringify(given)} stored: the first text in the group they claimed is answered, and nothing is stored`, async () => {
      const { familyId } = await atTheCoparentStep(walk, given);
      walkReplies = [{ reply: OFFER, coparentGroup: true, coparentGroupMode: null }];
      await says('can you start a new group with me and Sam?');
      await claimTheGroup(familyId);

      const { outcome, texts } = await saysInTheGroup('Hale what is on saturday');

      expect(outcome).toBe('handed_off');
      expect(coachTurns).toBe(1);
      expect(texts.map((post) => [post.path, post.text])).toEqual([
        [`/chats/${GROUP}/messages`, 'coach reply'],
      ]);
      expect(await loadOpenSession(db.database, PARENT)).toBeNull();
      const [row] = await db.database.select().from(schema.smsIntakeSessions);
      const stored = decodeIntakeForRecovery(row?.dataEncrypted as string).firstTouch?.given;
      expect([stored?.coparentGroup, stored?.coparentGroupMode]).toEqual([
        'coparentGroup' in given ? given.coparentGroup : undefined,
        'coparentGroupMode' in given ? given.coparentGroupMode : undefined,
      ]);
    });
  }

  it('their next 1:1 text is not asked about the other parent again, and the walk closes', async () => {
    const { familyId } = await atTheCoparentStep('in_thread');
    await claimTheGroup(familyId);
    walkReplies = [{ reply: "I'll take it from here." }];

    await says('done, you are in our group');

    expect(calls[0]?.payload.step).not.toBe('coparent');
    expect(await loadOpenSession(db.database, PARENT)).toBeNull();
  });

  const IGNORED = { outcome: 'ignored', reason: 'group_turn_during_intake' };

  it('a walk with more than the co-parent step left stays in the 1:1', async () => {
    const { familyId } = await atTheCoparentStep('in_thread', { connectGoogle: null });
    await claimTheGroup(familyId);

    const { outcome, texts } = await saysInTheGroup('Hale what is on saturday');

    expect(outcome).toMatchObject(IGNORED);
    expect(texts).toEqual([]);
    expect(await loadOpenSession(db.database, PARENT)).not.toBeNull();
  });

  it('a group the family has not claimed answers nothing', async () => {
    const { familyId } = await atTheCoparentStep('in_thread');
    await claimTheGroup(familyId);

    const { outcome } = await saysInTheGroup('hi all', 'chat-group-other');

    expect(outcome).toMatchObject(IGNORED);
  });

  it('flag off: an open walk keeps every group turn out, as today', async () => {
    vi.stubEnv(FLAG, '');
    const { familyId } = await atTheCoparentStep('in_thread');
    await claimTheGroup(familyId);

    const { outcome } = await saysInTheGroup('Hale what is on saturday');

    expect(outcome).toMatchObject(IGNORED);
  });
});

describe('the step before it, when the co-parent step is next, flag on', () => {
  const atGoogle = (offered: boolean) => atTheGoogleStep({}, offered);

  it('the link, with the Google no: the Family page goes under the reply', async () => {
    await atGoogle(true);
    walkReplies = [{ ...PICK, connectGoogle: false }];

    await says('skip google, send me the join link');

    expect(calls[0]?.payload.step).toBe('google');
    expect(JSON.stringify(posts)).toContain(FAMILY_PAGE);
    expect(await loadOpenSession(db.database, PARENT)).toBeNull();
  });

  it('a reply that carries the Google card has no line under it, so the pick waits for its step', async () => {
    await atGoogle(false);
    walkReplies = [
      {
        reply: 'Want me to connect your Gmail and calendar in one tap?',
        connectorsOffered: ['gmail', 'calendar'],
        coparentGroup: true,
        coparentGroupMode: 'link',
      },
    ];

    await says('the join link for Sam');

    expect(JSON.stringify(posts)).not.toContain(FAMILY_PAGE);
    expect(await stepStillOpen()).toBeNull();
    expect(await loadOpenSession(db.database, PARENT)).not.toBeNull();
  });

  for (const connectGoogle of [true, null]) {
    it(`Google ${connectGoogle ? 'taken' : 'asked'}: a draft that says the page is below the card is told why, and the rewrite goes`, async () => {
      await atGoogle(false);
      const google = {
        reply: connectGoogle
          ? 'One tap on the link connects your Gmail and calendar.'
          : 'Want me to connect your Gmail and calendar in one tap?',
        connectorsOffered: ['gmail', 'calendar'],
        connectGoogle,
      };
      walkReplies = [
        { ...PICK, ...google, reply: `Your Family page is below. ${google.reply}` },
        google,
      ];

      await says('the join link for Sam, and google too');

      const problem = calls[1]?.payload.retry?.problem;
      expect(problem).toContain('waits for its own step');
      expect(problem).not.toContain('set joinPointer to below');
      expect(posts.map((post) => post.text).join()).toContain(google.reply);
      const given = (await loadOpenSession(db.database, PARENT))?.firstTouch?.given;
      expect(given?.parentName).toBe('Ana');
      expect([given?.connectGoogle ?? null, given?.coparentGroup ?? null]).toEqual([
        connectGoogle,
        null,
      ]);
    });
  }

  it('a Google no refused: the rewrite is told the next ask is the join link', async () => {
    await atGoogle(true);
    walkReplies = [
      {
        reply: 'Got it. Who is the other parent? Want them in?',
        asksCount: 2,
        connectGoogle: false,
      },
      { reply: OFFER, connectGoogle: false },
    ];

    const { texts } = await says('skip google');

    expect(calls[1]?.payload.retry?.problem).toContain(`This message should ${LINK_ASK}.`);
    expect(texts.map((post) => post.text)).toEqual(sentAs(OFFER));
  });

  it('declining reminders records the decline and finishes the walk without asking again', async () => {
    const seeded = await atAnEarlierStep('in_thread', { coparentGroup: false });
    walkReplies = [
      { reply: 'Want reminders for swim?', scheduleDone: true, asksCount: 1 },
      { reply: 'Okay.', scheduleDone: true, asksCount: 0 },
    ];

    const turn = await says('No thanks');

    const retried = calls.find((call) => call.payload.retry);
    expect(retried?.payload.retry?.problem ?? '').not.toMatch(/reminders|map activities/i);
    expect(turn.texts.map((text) => text.text ?? '').join('\n')).not.toMatch(/\?/);
    expect(await loadOpenSession(db.database, PARENT)).toBeNull();
    const rows = await db.database
      .select({
        askKey: schema.optionalAskLedger.askKey,
        outcome: schema.optionalAskLedger.outcome,
        sendClass: schema.optionalAskLedger.sendClass,
      })
      .from(schema.optionalAskLedger)
      .where(eq(schema.optionalAskLedger.familyId, seeded.familyId));
    expect(rows).toContainEqual({
      askKey: 'schedule',
      outcome: 'declined',
      sendClass: 'logistics',
    });
  });

  it('two items answered at once: the reply asks the co-parent item, with the link', async () => {
    await atAnEarlierStep('in_thread', { connectGoogle: null });
    walkReplies = [{ reply: OFFER, connectGoogle: false, scheduleDone: true }];

    const { texts } = await says('no google and no reminders');

    expect(calls.map((call) => call.payload.missing)).toEqual([
      ['google', 'schedule', 'coparent'],
      ['coparent'],
    ]);
    expect(joinTold()).toEqual(IS_THE_LINK);
    expect(texts.map((post) => post.text)).toEqual(sentAs(OFFER));
  });

  it('the name reader, which has no link, has no co-parent ask to write either', async () => {
    const readsTheName = () =>
      readModelParentName(createFriendVoiceComposer(client), {
        parentWords: 'Ana',
        language: 'en',
        stored: {
          ...{ postal: true, kids: true, ages: true, gmail: true, calendar: true, schedule: true },
          ...{ activities: true, google: true, name: false, coparent: false },
        },
      });
    walkReplies = [
      { reply: 'Hi Ana.', parentName: 'Ana' },
      { reply: 'Hi Ana. Would a group help?', parentName: 'Ana' },
    ];

    await readsTheName();
    vi.stubEnv(FLAG, '');
    await readsTheName();

    expect(calls.map((call) => call.payload.next)).toEqual([null, 'coparent']);
  });

  const POINTS_AT_A_LINK = 'Tap the link below whenever you like, sound good?';

  it('a Google reply that points at a link nobody attached is not sent', async () => {
    await atGoogle(true);
    const reply = { reply: POINTS_AT_A_LINK, connectorsOffered: ['gmail', 'calendar'] };
    walkReplies = [reply, reply];

    const { texts } = await says('hm');

    expect(calls[0]?.payload.step).toBe('google');
    expect(JSON.stringify(calls[0]?.payload.facts.coparentJoin)).toContain('link');
    expect(JSON.stringify(calls[1]?.payload.retry)).toMatch(/link/i);
    expect(texts).toEqual([]);
  });

  it('positive control: the same words at the co-parent step are the join link, and go', async () => {
    await atTheCoparentStep('in_thread');
    walkReplies = [{ reply: POINTS_AT_A_LINK }];

    const { texts } = await says('hm');

    expect(texts.map((post) => post.text)).toEqual([POINTS_AT_A_LINK]);
  });
});

describe('a parent who brings the other parent up before the step, flag on', () => {
  const EARLIER: [string, 'in_thread' | 'older', Partial<FirstTouchGiven>, WalkReply][] = [
    ['activities', 'in_thread', { activitiesNone: false }, { reply: 'What do they do now?' }],
    ['names', 'in_thread', { parentName: null }, { reply: 'What should I call you?' }],
    [
      'google',
      'in_thread',
      { connectGoogle: null },
      {
        reply: 'Want me to connect your Gmail and calendar?',
        connectorsOffered: ['gmail', 'calendar'],
      },
    ],
    ['schedule', 'in_thread', {}, { reply: 'Want a reminder for the swim?' }],
    [
      'email',
      'older',
      { connectGmail: null, connectCalendar: null },
      { reply: 'Want me to connect your Gmail?', connectorsOffered: ['gmail'] },
    ],
    ['schedule', 'older', {}, { reply: 'Want a reminder for the swim?' }],
  ];
  for (const [step, walk, given, ask] of EARLIER) {
    it(`${walk} walk, at ${step}: the model has the link and the rules, and the item stays open`, async () => {
      await atAnEarlierStep(walk, given);
      walkReplies = [ask];

      const { texts } = await says('can you add my husband Sam to this too?');

      expect(calls.map((call) => call.payload.step)).toEqual([step]);
      expect(calls[0]?.payload.missing?.at(-1)).toBe('coparent');
      expect(calls[0]?.system).toContain(THE_RULES);
      expect(joinTold()).toEqual(IS_THE_LINK);
      expect(texts[0]?.text).toContain(ask.reply);
      expect(await stepStillOpen()).toBeNull();
      expect(await loadOpenSession(db.database, PARENT)).not.toBeNull();
    });

    it(`positive control, ${walk} walk, at ${step}, flag off: the group item alone, as today`, async () => {
      vi.stubEnv(FLAG, '');
      await atAnEarlierStep(walk, given);
      walkReplies = [ask];

      await says('can you add my husband Sam to this too?');

      expect(calls[0]?.system).toContain(GROUP_ITEM);
      expect(calls[0]?.system).not.toContain(THE_RULES);
      expect(JSON.stringify(calls[0]?.payload.facts.coparentJoin)).not.toContain(LINK_HOW);
    });
  }

  it('a draft that offers a group is not sent, and the rewrite is', async () => {
    const [, walk, given, ask] = EARLIER[2] as (typeof EARLIER)[number];
    await atAnEarlierStep(walk, given);
    const group = `A group with him and me would do it. ${ask.reply}`;
    walkReplies = [{ ...ask, reply: group, joinPointer: 'hale_starts' }, ask];

    const { texts } = await says('can you add my husband Sam to this too?');

    expect(calls).toHaveLength(2);
    expect(texts.map((post) => post.text)).toEqual([ask.reply]);
  });

  it('a rewrite that may not say link is told to name the Family page', async () => {
    await atAnEarlierStep('in_thread', {});
    walkReplies = [
      { reply: 'Le lien est sur ta page Famille. Un rappel pour la piscine ?' },
      { reply: 'Ça passe par ta page Famille. Un rappel pour la piscine ?' },
    ];

    const { texts } = await says('ajoute mon mari Sam aussi ?');

    expect(calls[1]?.payload.retry?.problem).toContain('their Family page');
    expect(texts.map((post) => post.text)).toEqual([
      'Ça passe par ta page Famille. Un rappel pour la piscine ?',
    ]);
  });

  it('positive control, flag off: the same rewrite is told what main tells it', async () => {
    vi.stubEnv(FLAG, '');
    await atAnEarlierStep('in_thread', {});
    walkReplies = [
      { reply: 'Le lien est juste ici. Un rappel pour la piscine ?' },
      { reply: 'Un rappel pour la piscine ?' },
    ];

    await says('ajoute mon mari Sam aussi ?');

    expect(calls[1]?.payload.retry?.problem).toContain('Do not mention a link.');
    expect(calls[1]?.payload.retry?.problem).not.toContain('Family page');
  });

  const before = async (state: 'no_family' | 'ladder' | 'watch') => {
    if (state === 'no_family') {
      walkReplies = [{ reply: 'Hi, I am Hale. What is your postal code?' }];
      return says('hi, can you add my husband Sam too?');
    }
    await atTheCoparentStep('ladder');
    const session = await loadOpenSession(db.database, PARENT);
    if (!session) throw new Error('the walk was not seeded');
    await saveSession(
      db.database,
      session,
      state === 'ladder' ? { ladderNext: 'gmail' } : { state: 'awaiting_watch_reply' },
      NOW,
    );
    walkReplies = [
      { reply: 'Want me to connect your Gmail?', connectorsOffered: ['gmail'] },
      { reply: 'The link did not go. Try again?' },
    ];
    return says('can you add my husband Sam too?');
  };
  for (const state of ['no_family', 'ladder', 'watch'] as const) {
    it(`a turn that holds no link (${state}): no way in the facts, and the rules`, async () => {
      await before(state);

      const spoken = calls.filter((call) => call.system.includes(GROUP_ITEM));
      expect(spoken.length).toBeGreaterThan(0);
      for (const call of spoken) {
        expect(call.payload.facts.coparentJoin).toBeNull();
        expect(call.system).toContain(THE_RULES);
      }
    });
  }
});

describe('a pick is stored and another item is open, flag on', () => {
  const picked = (mode: 'existing' | 'new' | 'link', cardSent = false) =>
    atTheGoogleStep({ coparentGroup: true, coparentGroupMode: mode }, cardSent);
  const ASKS_GOOGLE = {
    reply: 'Want me to connect your Gmail and calendar in one tap?',
    connectorsOffered: ['gmail', 'calendar'],
  };

  for (const body of ['Sam 905-555-0182', 'can you start a group with Sam instead?', 'our group']) {
    for (const mode of ['existing', 'new', 'link'] as const) {
      it(`${mode}, ${JSON.stringify(body)}: the model has the link and the rules`, async () => {
        await picked(mode);
        walkReplies = [ASKS_GOOGLE];

        await says(body);

        expect(calls[0]?.payload.step).toBe('google');
        expect(calls[0]?.system).toContain(THE_RULES);
        expect(joinTold()).toEqual(IS_THE_LINK);
        expect(toTheCoParent()).toEqual([]);
        expect(opened()).toEqual([]);
        expect(await stepStillOpen()).toBe(true);
      });
    }
  }

  it('one step before the co-parent step: the rules ride with the link', async () => {
    await atTheCoparentStep('in_thread', { connectGoogle: null });
    walkReplies = [ASKS_GOOGLE];

    await says('Sam 905-555-0182');

    expect(calls[0]?.payload.step).toBe('google');
    expect(calls[0]?.payload.facts.coparentJoin).not.toBeNull();
    expect(calls[0]?.system).toContain(THE_RULES);
  });

  it('Hale already in their group, nothing picked: the link and the rules', async () => {
    const { familyId } = await atTheGoogleStep({}, false);
    await claimTheGroup(familyId);
    walkReplies = [ASKS_GOOGLE];

    await says('so is Sam in now that you are in our group?');

    expect(calls[0]?.payload.step).toBe('google');
    expect(joinTold()).toEqual(IS_THE_LINK);
    expect(calls[0]?.system).toContain(THE_RULES);
  });

  const storedMode = async () =>
    (await loadOpenSession(db.database, PARENT))?.firstTouch?.given?.coparentGroupMode;

  it('a pick echoed with no link named puts no line under the reply', async () => {
    await picked('existing', true);
    walkReplies = [{ ...ASKS_GOOGLE, coparentGroup: true }];

    const { texts } = await says('ok');

    expect(texts.map((post) => post.text)).toEqual([ASKS_GOOGLE.reply]);
    expect(JSON.stringify(posts)).not.toContain(FAMILY_PAGE);
    expect(await storedMode()).toBe('existing');
  });

  it('the link named while Google is open: no page goes yet, and its turn takes the pick', async () => {
    await picked('existing', true);
    const drafted = { ...ASKS_GOOGLE, ...PICK, reply: `${PICK.reply} ${ASKS_GOOGLE.reply}` };
    walkReplies = [drafted, ASKS_GOOGLE, { reply: OFFER, connectGoogle: false }, PICK];

    const { texts } = await says('send them the link instead');

    expect(texts.map((post) => post.text)).toEqual([ASKS_GOOGLE.reply]);
    expect(await storedMode()).toBe('existing');
    await says('no google');
    expect(JSON.stringify(posts)).not.toContain(FAMILY_PAGE);
    await says('yes, the link');
    expect(JSON.stringify(posts)).toContain(FAMILY_PAGE);
    expect((await says('Sam: 905-555-0182')).handler).toBe('co_parent_number');
  });

  it('a parent who said no, and then asks: the link and the rules, and the item is not asked', async () => {
    await atTheCoparentStep('in_thread', { coparentGroup: false, connectGoogle: null });
    walkReplies = [ASKS_GOOGLE];

    await says('actually, can you add Sam?');

    expect(calls[0]?.payload.missing).toEqual(['google']);
    expect(joinTold()).toEqual(IS_THE_LINK);
    expect(calls[0]?.system).toContain(THE_RULES);
  });

  it('the seat is filled: no way is in the facts, and the rules still ride', async () => {
    const { familyId } = await picked('existing');
    await seatACoParent(familyId);
    walkReplies = [ASKS_GOOGLE];

    await says('can you start a group with Sam instead?');

    expect(calls[0]?.payload.step).toBe('google');
    expect(calls[0]?.payload.facts.coparentJoin).toBeNull();
    expect(calls[0]?.system).toContain(THE_RULES);
  });

  it('flag off: the facts and the system text are what main sends', async () => {
    vi.stubEnv(FLAG, '');
    await picked('existing');
    walkReplies = [ASKS_GOOGLE];

    await says('can you start a group with Sam instead?');

    expect(calls[0]?.payload.facts.coparentJoin).toBeNull();
    expect(calls[0]?.system).not.toContain(THE_RULES);
  });
});

describe('the reply and the page agree, flag on', () => {
  const googleLink = () => posts.filter((post) => post.text?.includes('to=google'));
  const withTheOneLink = () => {
    vi.stubEnv('CONNECT_LINK_CODE_ENABLED', 'true');
    vi.stubEnv('FAMILY_SCOPED_SEND_KEYS_ENABLED', 'true');
  };

  // A reading that takes the pick at a step whose own item is still open.
  for (const [step, given, ask] of [
    ['activities', { activitiesNone: false }, 'What do they do now?'],
    ['names', { parentName: null }, 'What should I call you?'],
    ['schedule', {}, 'Want a reminder for the swim?'],
  ] as const) {
    it(`at ${step}, "sure" read as the link: nothing is stored, no page goes, and the item is asked later`, async () => {
      await atAnEarlierStep('in_thread', given);
      walkReplies = [{ reply: ask, coparentGroup: true, coparentGroupMode: 'link' }];

      const { texts } = await says('sure');

      expect(calls.map((call) => call.payload.step)).toEqual([step]);
      expect(texts.map((post) => post.text)).toEqual([ask]);
      expect(await stepStillOpen()).toBeNull();
    });

    it(`at ${step}, a draft that says the page is below is not sent, and the rewrite is`, async () => {
      await atAnEarlierStep('in_thread', given);
      walkReplies = [{ ...PICK, reply: `${PICK.reply} ${ask}`, asksCount: 1 }, { reply: ask }];

      const { texts } = await says('send me the join link for Sam');

      expect(calls).toHaveLength(2);
      expect(texts.map((post) => post.text)).toEqual([ask]);
      expect(JSON.stringify(posts)).not.toContain(FAMILY_PAGE);
      expect(await stepStillOpen()).toBeNull();
    });
  }

  it('with a yes to Google in the same text, the Google card has its own words, and the pick waits', async () => {
    withTheOneLink();
    await atTheCoparentStep('in_thread', { activitiesNone: false, connectGoogle: null });
    const swim = {
      activities: [{ child: 'Robin', activity: 'swim', when: null }],
      connectGoogle: true,
      connectorsOffered: ['gmail', 'calendar'],
    };
    const card = { ...swim, reply: 'Google first, one tap. Would you like Sam in on this too?' };
    walkReplies = [{ ...PICK, ...swim }, card];

    await says('swim. connect my google calendar, and send me the join link for Sam');

    expect(posts.flatMap((post) => post.text ?? [])).toEqual([
      card.reply,
      expect.stringContaining('to=google'),
    ]);
    expect(await stepStillOpen()).toBeNull();
    walkReplies = [PICK];
    await says('yes');
    expect(JSON.stringify(posts)).toContain(FAMILY_PAGE);
  });

  it('a Google card still owed waits for a reply with no page under it, and goes with that one', async () => {
    withTheOneLink();
    await atTheCoparentStep('in_thread', { connectGoogle: true });
    walkReplies = [PICK, { reply: 'Here is Google, one tap.' }];

    await says('yes, the link please');

    expect(posts.flatMap((post) => post.text ?? [])).toEqual([PICK.reply, FAMILY_PAGE]);
    expect(googleLink()).toEqual([]);
    expect(await stepStillOpen()).toBe(true);
    await says('thanks');
    expect(googleLink()).toHaveLength(1);
  });

  it('positive control, no pick: the owed card goes with the reply', async () => {
    withTheOneLink();
    await atTheCoparentStep('in_thread', { connectGoogle: true });
    walkReplies = [{ reply: 'No problem.', coparentGroup: false }];

    await says('no thanks');

    expect(googleLink()).toHaveLength(1);
  });

  for (const given of [{}, { activitiesNone: false, connectGoogle: null }]) {
    it(`"just send me the link" that ends the walk, ${JSON.stringify(given)}: the page goes under the reply`, async () => {
      await atTheCoparentStep('in_thread', given);
      walkReplies = [{ ...PICK, stopAsking: true }];

      const { texts } = await says('enough questions, just send me the join link for Sam');

      expect(texts.map((post) => post.text)).toEqual([PICK.reply, FAMILY_PAGE]);
      expect(await loadOpenSession(db.database, PARENT)).toBeNull();
      expect((await says('Sam: 905-555-0182')).handler).toBe('co_parent_number');
    });
  }

  it('a yes to the Google card above and the link in one text: the rewrite is told which comes first', async () => {
    await atTheGoogleStep({}, true);
    const draft = { ...PICK, connectGoogle: true, connectorsOffered: ['gmail', 'calendar'] };
    walkReplies = [
      { ...draft, reply: `Great, tap the link above. ${PICK.reply}` },
      { ...draft, reply: 'Great, tap the link above.', joinPointer: null, coparentGroup: null },
    ];

    const { texts } = await says('yes please, and send me the join link for Sam');

    expect(calls[1]?.payload.retry?.problem).toContain('waits for its own step');
    expect(texts.map((post) => post.text)).toEqual(['Great, tap the link above.']);
    const given = (await loadOpenSession(db.database, PARENT))?.firstTouch?.given;
    expect([given?.connectGoogle, given?.coparentGroup ?? null]).toEqual([true, null]);
  });

  // The item has no turn to wait for, so the link they ask for goes when they ask.
  for (const why of ['a no before', 'their group is claimed']) {
    it(`at an earlier step, with ${why}: the page goes with the reply that says so`, async () => {
      const no = why === 'a no before' ? { coparentGroup: false } : {};
      const { familyId } = await atAnEarlierStep('in_thread', { activitiesNone: false, ...no });
      if (why !== 'a no before') await claimTheGroup(familyId);
      const reply = `${PICK.reply} What do they do now?`;
      walkReplies = [{ ...PICK, reply, asksCount: 1, asks: true }];

      const { texts } = await says('actually, send me the join link for Sam');

      expect(calls[0]?.payload.missing).not.toContain('coparent');
      expect(texts.map((post) => post.text)).toEqual([...asSent(reply), FAMILY_PAGE]);
      expect(await stepStillOpen()).toBe(true);
    });
  }

  it('a reminder to confirm keeps the schedule open, so the pick waits', async () => {
    await atAnEarlierStep('in_thread', {});
    const adds = { scheduleAdds: [{ line: 1, title: 'Swim', startsAt: '2026-11-28T10:00' }] };
    const reply = 'Okay, noted.';
    walkReplies = [
      { ...PICK, ...adds, scheduleDone: true },
      { reply, scheduleDone: true, asksCount: 0 },
    ];

    await says('remind me, and then the join link for Sam');

    expect(JSON.stringify(posts)).not.toContain(FAMILY_PAGE);
    expect(await stepStillOpen()).toBeNull();
  });

  it('the link taken on a stop is stored over a no, so the number sent next is answered', async () => {
    await atTheCoparentStep('in_thread', { activitiesNone: false, coparentGroup: false });
    walkReplies = [{ ...PICK, stopAsking: true }];

    await says('enough questions. actually send me the join link for Sam');

    expect((await says('Sam: 905-555-0182')).handler).toBe('co_parent_number');
  });

  it('positive control, a stop with no pick: no page goes', async () => {
    await atTheCoparentStep('in_thread', { activitiesNone: false });
    walkReplies = [{ reply: 'Okay, no more questions.', stopAsking: true }];

    const { texts } = await says('enough questions');

    expect(texts.map((post) => post.text)).toEqual(['Okay, no more questions.']);
  });

  for (const walk of ['in_thread', 'older', 'ladder'] as const) {
    for (const joinPointer of [null, 'missing']) {
      it(`${walk} walk, a reply that does not point at the page (${joinPointer}) is told to, and the rewrite goes`, async () => {
        await atTheCoparentStep(walk);
        const pointed = walk === 'ladder' ? { ...BELOW, reply: OFFER } : PICK;
        walkReplies = [{ ...pointed, joinPointer }, pointed];

        const { texts } = await says('yes');

        expect(calls[1]?.payload.retry?.problem).toContain('right below this reply');
        expect(texts.map((post) => post.text)).toEqual([pointed.reply, FAMILY_PAGE]);
      });
    }
  }

  const theirFirstTurn = (given: Partial<FirstTouchGiven> = {}) =>
    createSession(db.database, {
      phoneE164: PARENT,
      state: 'awaiting_ages',
      sourceCode: null,
    }).then((session) =>
      saveSession(
        db.database,
        session,
        {
          collected: {
            children: [{ name: 'Robin', ageMonths: null, agePrecision: null }],
            postalCode: null,
          },
          transcript: [
            {
              direction: 'out',
              body: 'How old is Robin?',
              providerId: 'earlier-reply',
              at: NOW.toISOString(),
              asked: true,
            },
          ],
          firstTouch: {
            language: 'en',
            place: null,
            locationRequest: null,
            given: { ...ANSWERED, activitiesNone: false, placeDeclined: true, ...given },
          },
        },
        NOW,
      ),
    );
  const AGE = {
    reply: 'Got it.',
    children: [{ name: 'Robin', ageMonths: 48, agePrecision: 'years' }],
  };

  it('the turn that creates the family knows the way, and takes no pick', async () => {
    await theirFirstTurn({ parentName: null, connectGoogle: null });
    const ask = 'It goes through your Family page. What does Robin do now?';
    walkReplies = [AGE, { ...PICK, reply: `${PICK.reply} ${ask}`, asksCount: 1 }, { reply: ask }];

    const { texts } = await says('4! and can you add my husband Sam to this too?');

    expect(calls[1]?.payload.missing).toContain('coparent');
    expect(joinTold(calls[1])).toEqual(IS_THE_WAY);
    expect(texts.map((post) => post.text)).toEqual([ask]);
    expect(JSON.stringify(posts)).not.toContain(FAMILY_PAGE);
    expect(await stepStillOpen()).toBeNull();
  });

  it('with everything else told up front, that turn asks the co-parent item, and the next takes it', async () => {
    await theirFirstTurn({ activitiesNone: true });
    walkReplies = [AGE, { reply: OFFER }, PICK];

    const { texts } = await says('4!');

    expect(calls[1]?.payload).toMatchObject({ step: 'coparent', missing: ['coparent'] });
    expect(texts.map((post) => post.text)).toEqual(sentAs(OFFER));
    await says('yes please');
    expect(JSON.stringify(posts)).toContain(FAMILY_PAGE);
  });

  it('positive control, flag off: that turn asks about a group, as today', async () => {
    vi.stubEnv(FLAG, '');
    await theirFirstTurn({ activitiesNone: true });
    walkReplies = [AGE, { reply: 'Would a group chat with the other parent help?' }];

    await says('4!');

    expect(calls[1]?.payload).toMatchObject({ step: 'coparent', missing: ['coparent'] });
    expect(JSON.stringify(calls[1]?.payload.facts.coparentJoin ?? null)).not.toContain(LINK_HOW);
  });

  it('a map that was owed and the reply after it are told the same of the way', async () => {
    await atAnEarlierStep('in_thread', { activitiesNone: false });
    const session = await loadOpenSession(db.database, PARENT);
    const coldStart = session?.firstTouch?.coldStart;
    if (!session?.firstTouch || !coldStart) throw new Error('the walk was not seeded');
    await saveSession(
      db.database,
      session,
      { firstTouch: { ...session.firstTouch, coldStart: { ...coldStart, findDelivered: false } } },
      NOW,
    );
    walkReplies = [
      { reply: 'Here is what is on.', groupLeads: ['For Robin:'], joinPointer: null },
      { reply: 'What does Robin do now?' },
    ];

    await says('and can you add my husband Sam too?');

    expect(calls.map((call) => call.payload.step)).toEqual(['find_show', 'activities']);
    expect(calls.map((call) => joinTold(call)?.how)).toEqual([IS_THE_WAY.how, IS_THE_WAY.how]);
  });
});

describe('a number sent afterwards, flag on', () => {
  it('while the walk is open: one model-written reply, nothing to the number, no coach', async () => {
    await atTheCoparentStep('in_thread');
    walkReplies = [{ reply: OFFER }, { reply: OFFER }];
    await says('can you start a new group with Sam?');

    const { outcome, texts } = await says('Sam 905-555-0182');

    expect(outcome).toBe('intake');
    expect(texts.map((post) => [post.path, post.text])).toEqual(
      sentAs(OFFER).map((text) => [`/chats/${CHAT}/messages`, text]),
    );
    expect(toTheCoParent()).toEqual([]);
    expect(coachTurns).toBe(0);
  });

  it('after the session is gone, the delivered ask still claims the number', async () => {
    await atTheCoparentStep('in_thread');
    walkReplies = [{ reply: OFFER }];
    await says('can you start a new group with Sam?');
    await closeTheWalk();

    await numberIsAnsweredByHale('Sam 905-555-0182', 'imessage');
  });

  for (const pipe of ['imessage', 'sms'] as const) {
    it(`${pipe}: a parent told before this fix that Hale would start the group`, async () => {
      await atTheCoparentStep('in_thread', TOLD_HALE_STARTS_IT, true);
      if (pipe === 'sms') {
        await db.database
          .update(schema.channelMessages)
          .set({ channel: 'sms', providerChatId: null });
      }
      await numberIsAnsweredByHale('9055550182', pipe);
    });
  }

  for (const walk of ['in_thread', 'older'] as const) {
    it(`${walk} walk: asked after a connect, they picked the link, then the number`, async () => {
      await connectLands({ walk, service: 'iMessage' });
      walkReplies = [PICK];
      await says('the link please');
      expect(await loadOpenSession(db.database, PARENT)).toBeNull();

      await numberIsAnsweredByHale('Sam 905-555-0182', 'imessage');
    });

    it(`${walk} walk: asked after a connect and the session is gone, then the number`, async () => {
      await connectLands({ walk, service: 'iMessage' });
      await closeTheWalk();

      await numberIsAnsweredByHale('Sam 905-555-0182', 'imessage');
    });
  }

  it("asked after a connect, they picked the link, then Nana's number is the coach's turn", async () => {
    await connectLands({ service: 'iMessage' });
    walkReplies = [PICK];
    await says('the link please');
    otherParent = false;

    const { handler } = await says('Nana 905-555-0182');

    expect(calls.at(-1)?.payload.kind).toBe('add_co_parent');
    expect(handler).not.toBe('co_parent_number');
    expect(coachTurns).toBe(1);
    expect(toTheCoParent()).toEqual([]);
  });

  it('an ask after a connect that Linq never took claims no number', async () => {
    await connectLands({ service: 'iMessage' });
    await db.database
      .update(schema.channelMessages)
      .set({ providerMessageId: null })
      .where(eq(schema.channelMessages.templateKey, 'onboarding:coparent_ask'));
    await closeTheWalk();

    const { handler } = await says('Sam 905-555-0182');

    expect(handler).not.toBe('co_parent_number');
    expect(coachTurns).toBe(1);
  });

  it('flag off: the ask after a connect claims no number on SMS, as today', async () => {
    vi.stubEnv(FLAG, '');
    await connectLands({ service: 'iMessage' });
    await db.database.update(schema.channelMessages).set({ channel: 'sms', providerChatId: null });
    await closeTheWalk();

    const { handler } = await says('Sam 905-555-0182', PARENT, 'sms');

    expect(handler).not.toBe('co_parent_number');
    expect(coachTurns).toBe(1);
  });

  it('the link picked one step early, with the Google no, then the number', async () => {
    await atTheGoogleStep({}, true);
    walkReplies = [{ ...PICK, connectGoogle: false }];
    await says('skip google, send me the join link');
    expect(await loadOpenSession(db.database, PARENT)).toBeNull();

    await numberIsAnsweredByHale('Sam 905-555-0182', 'imessage');
  });

  it("in a group the family has not claimed, the parent's own Family page stays out of the reply", async () => {
    await atTheCoparentStep('in_thread', TOLD_HALE_STARTS_IT, true);

    const { handler } = await saysInTheGroup('Sam 905-555-0182');

    expect(handler).toBe('co_parent_number');
    expect(linkTold()).toBeNull();
    expect(calls.at(-1)?.payload.facts.answering?.lastFromHale).toBeNull();
    expect(JSON.stringify(posts)).not.toContain(FAMILY_PAGE);
    expect(toTheCoParent()).toEqual([]);
  });

  it('a seat filled since: the coach has the number and the model is not asked', async () => {
    const { familyId } = await atTheCoparentStep('in_thread', TOLD_HALE_STARTS_IT, true);
    await seatACoParent(familyId);

    const { handler } = await says('Sam 905-555-0182');

    expect(handler).not.toBe('co_parent_number');
    expect(calls).toEqual([]);
    expect(coachTurns).toBe(1);
  });

  for (const [said, answer] of [
    ['no', false],
    ['nothing yet (positive control)', null],
  ] as const) {
    it(`asked, and the parent said ${said}: ${answer === false ? 'the coach has the number and the model is not asked' : 'Hale answers it'}`, async () => {
      const seeded = await atTheCoparentStep('in_thread', { coparentGroup: answer }, true);
      await db.database.insert(schema.channelMessages).values({
        ...seeded,
        channel: 'imessage',
        direction: 'out',
        category: 'reply',
        templateKey: 'intake:coparent_ask',
        providerMessageId: 'the-ask',
        providerChatId: CHAT,
        status: 'delivered',
        sentAt: NOW,
        createdAt: NOW,
      });

      const { handler } = await says('9055550182');

      expect(handler === 'co_parent_number').toBe(answer === null);
      expect(calls).toHaveLength(answer === null ? 1 : 0);
      expect(coachTurns).toBe(answer === null ? 0 : 1);
      expect(toTheCoParent()).toEqual([]);
    });
  }

  it("the model reads whose number it is from the parent's words and what Hale last said", async () => {
    await atTheCoparentStep('in_thread');
    walkReplies = [{ reply: OFFER }];
    await says('can you start a new group with Sam?');
    await closeTheWalk();

    await says('her number is 905-555-0182');

    expect(calls.at(-1)?.payload.facts).toMatchObject({
      name: null,
      otherParent: 'read_it',
      words: 'her number is',
      answering: { to: 'the_coparent_ask' },
    });
    // Both bubbles share a timestamp, so either sentence of the sent reply can be last.
    expect(asSent(OFFER)).toContain(calls.at(-1)?.payload.facts.answering?.lastFromHale);
  });

  for (const body of ['Dr Patel 905-555-0182', 'Nana 905-555-0182']) {
    for (const was of ['asked', 'told Hale starts it'] as const) {
      it(`${body.slice(0, 4)}, ${was}: read as somebody else's, it is the coach's turn and no join link goes`, async () => {
        otherParent = false;
        if (was === 'asked') {
          await atTheCoparentStep('in_thread');
          walkReplies = [{ reply: OFFER }];
          await says('can you start a new group with Sam?');
          await db.database
            .update(schema.smsIntakeSessions)
            .set({ state: 'complete', closedAt: NOW });
        } else {
          await atTheCoparentStep('in_thread', TOLD_HALE_STARTS_IT, true);
        }

        const { handler, texts } = await says(body);

        expect(calls.at(-1)?.payload.kind).toBe('add_co_parent');
        expect(handler).not.toBe('co_parent_number');
        expect(coachTurns).toBe(1);
        expect(texts.map((post) => post.text)).toEqual(['coach reply']);
        expect(JSON.stringify(posts)).not.toContain(FAMILY_PAGE);
        expect(toTheCoParent()).toEqual([]);
      });
    }
  }

  const SENTENCES = [
    'Sam: 905-555-0182',
    "here's her number: 905-555-0182",
    "905-555-0182 that's Sam",
    'can you just text him? 905-555-0182',
    "Sam's cell is 905 555 0182 thanks",
    '(905) 555-0182 my husband',
    'Sam, 9055550182',
    '905\u2011555\u20110182',
    '\u2068(905) 555-0182\u2069',
  ];
  const pickedTheLink = async () => {
    await atTheCoparentStep('in_thread');
    walkReplies = [PICK];
    await says('the link please');
    expect(await loadOpenSession(db.database, PARENT)).toBeNull();
    calls = [];
    posts = [];
  };

  for (const body of SENTENCES) {
    it(`in the parent's own words, ${JSON.stringify(body)}: the model reads it and Hale answers`, async () => {
      await pickedTheLink();

      await numberIsAnsweredByHale(body, 'imessage');
    });
  }

  const UNRELATED = [
    'put my husband Sam as the emergency contact on the swim form, 905-555-0182',
    'can you book swim for Robin? call my husband at 905-555-0182 if the rink needs him',
  ];
  const DOORS = [
    ['asked', pickedTheLink],
    [
      'told Hale starts it',
      () => atTheCoparentStep('in_thread', TOLD_HALE_STARTS_IT, true).then(() => undefined),
    ],
  ] as const;

  for (const [was, seed] of DOORS) {
    for (const body of UNRELATED) {
      it(`${was}: the other parent's number in another request is the coach's turn, ${JSON.stringify(body)}`, async () => {
        await seed();
        answersTheAsk = false;

        const { handler, texts } = await says(body);

        expect(calls.map((call) => call.payload.kind)).toEqual(['add_co_parent']);
        expect(handler).not.toBe('co_parent_number');
        expect(coachTurns).toBe(1);
        expect(texts.map((post) => post.text)).toEqual(['coach reply']);
        expect(JSON.stringify(posts)).not.toContain(FAMILY_PAGE);
        expect(toTheCoParent()).toEqual([]);
      });
    }

    it(`${was}, positive control: the same number given to bring them in is answered by Hale`, async () => {
      await seed();

      await numberIsAnsweredByHale('my husband Sam is 905-555-0182, text him to join', 'imessage');
    });

    it(`${was}: a reading that does not say what the number is for sends nothing and pages #ops`, async () => {
      await seed();
      answersTheAsk = null;

      const { texts } = await says(UNRELATED[0] as string);

      expect(texts).toEqual([]);
      expect(coachTurns).toBe(0);
      expect(pages.join('\n')).toContain('add_them_yourself_unwritten');
    });
  }

  it('only the number door asks the model what the number is for, and tells it the rule', async () => {
    await pickedTheLink();

    await says('Sam: 905-555-0182');
    expect(calls.at(-1)?.tool).toContain('answersTheAsk');
    expect(calls.at(-1)?.system).toContain('`answersTheAsk`');

    await says('add Sam 905-555-0182 as dad');
    expect(calls.at(-1)?.payload.kind).toBe('add_co_parent');
    expect(calls.at(-1)?.tool).not.toContain('answersTheAsk');
  });

  const SCHOOL = 'the school line is 905-555-0182, when do they open?';

  it("a question with the school's number in it is read as not theirs, and the coach answers", async () => {
    await pickedTheLink();
    otherParent = false;

    const { handler, texts } = await says(SCHOOL);

    expect(calls.map((call) => call.payload.facts.words)).toEqual([
      'the school line is , when do they open?',
    ]);
    expect(handler).not.toBe('co_parent_number');
    expect(coachTurns).toBe(1);
    expect(texts.map((post) => post.text)).toEqual(['coach reply']);
  });

  it('a date is not a number: the coach has it and the model is not asked', async () => {
    await pickedTheLink();

    await says('can you check 2026-12-05 at 10:30 for swim?');

    expect(coachTurns).toBe(1);
    expect(calls).toEqual([]);
  });

  for (const [who, given] of [
    ['never asked', {}],
    ['who said no', { coparentGroup: false }],
  ] as const) {
    it(`a parent ${who}: a text with a number in it costs no model call`, async () => {
      await atTheCoparentStep('in_thread', given, true);

      await says(SCHOOL);

      expect(coachTurns).toBe(1);
      expect(calls).toEqual([]);
    });
  }

  for (const [when, age, takes] of [
    ['fresh', 1, true],
    ['over', 73, false],
  ] as const) {
    it(`a side turn hands a sentence with a number back only while the ask is fresh: ${when}`, async () => {
      const seeded = await atTheCoparentStep('in_thread');
      walkReplies = [{ reply: OFFER }];
      await says('can you start a new group with Sam?');
      await closeTheWalk();
      await db.database
        .update(schema.channelMessages)
        .set({ sentAt: new Date(NOW.getTime() - age * 3_600_000) });

      const door = routerDeps().handlers.find((handler) => handler.name === 'co_parent_number');
      const took = await door?.detects(db.database, {
        ...seeded,
        body: 'Sam: 905-555-0182',
        now: NOW,
        openQuestions: async () => [],
        inboundChannelMessageId: '99999999-9999-4999-8999-999999999999',
      });

      expect(took).toBe(takes);
    });
  }

  for (const [key, invites] of [
    ['the co-parent step', false],
    ['the ladder ask (positive control)', true],
  ] as const) {
    it(`flag turned off later: a row ${key} wrote ${invites ? 'invites' : 'invites nobody'}`, async () => {
      const { familyId } = await atTheCoparentStep(invites ? 'ladder' : 'in_thread');
      walkReplies = [{ reply: OFFER, joinPointer: invites ? 'below' : null }];
      await says('can you start a new group with Sam?');
      await closeTheWalk();
      await db.database
        .update(schema.channelMessages)
        .set({ channel: 'sms', providerChatId: null })
        .where(eq(schema.channelMessages.familyId, familyId));
      vi.stubEnv(FLAG, '');

      await says('Sam 905-555-0182', PARENT, 'sms');

      expect(toTheCoParent().length > 0).toBe(invites);
    });
  }

  it("flag off, after the ladder ask: the number in a sentence stays the coach's turn, as today", async () => {
    const { familyId } = await atTheCoparentStep('ladder');
    walkReplies = [{ ...BELOW, reply: OFFER }];
    await says('can you start a new group with Sam?');
    await closeTheWalk();
    await db.database
      .update(schema.channelMessages)
      .set({ channel: 'sms', providerChatId: null })
      .where(eq(schema.channelMessages.familyId, familyId));
    vi.stubEnv(FLAG, '');

    const { handler } = await says('Sam: 905-555-0182', PARENT, 'sms');

    expect(handler).not.toBe('co_parent_number');
    expect(coachTurns).toBe(1);
    expect(toTheCoParent()).toEqual([]);
  });

  describe("once Hale is in the family's group", () => {
    const asksToAdd = {
      'the number': 'Sam 905-555-0182',
      'add as my partner': 'add Sam 905-555-0182 as my partner',
      'add as dad': 'add Sam 905-555-0182 as dad',
    };

    for (const [door, body] of Object.entries(asksToAdd)) {
      for (const claimed of [true, false]) {
        it(`${door}, in the 1:1, claimed ${claimed}: only the join link`, async () => {
          const { familyId } = await atTheCoparentStep('in_thread', TOLD_HALE_STARTS_IT, true);
          if (claimed) await claimTheGroup(familyId);

          await says(body);

          expect(linkTold()).toEqual(IS_THE_LINK);
          expect(JSON.stringify(posts)).toContain(FAMILY_PAGE);
          expect(toTheCoParent()).toEqual([]);
        });
      }

      it(`${door}, in the group: no way is offered`, async () => {
        const { familyId } = await atTheCoparentStep('in_thread', TOLD_HALE_STARTS_IT, true);
        await claimTheGroup(familyId);

        const { texts } = await saysInTheGroup(body);

        expect(linkTold()).toBeNull();
        expect(texts.map((post) => [post.path, post.text])).toEqual([
          [
            `/chats/${GROUP}/messages`,
            expect.stringMatching(/^I never text anyone first\. So I can't add \w+ from here\.$/),
          ],
        ]);
        expect(toTheCoParent()).toEqual([]);
      });
    }
  });

  it('a number the coach answers with an invite it cannot back: no group is offered, and no stand-in line is texted', async () => {
    await atTheCoparentStep('in_thread', {}, true);
    enforceInviteClaims = true;
    coachReply = "I'll send them an invite.";

    const { texts } = await says('Sam 905-555-0182');

    // A turn the coach cannot back sends nothing and pages #ops; no apology stands in.
    expect(texts.map((post) => post.text)).toEqual([]);
    expect(toTheCoParent()).toEqual([]);
  });

  it('positive control, flag off: the same turn is the ask to start a group with the number', async () => {
    vi.stubEnv(FLAG, '');
    await atTheCoparentStep('in_thread', {}, true);
    enforceInviteClaims = true;
    coachReply = "I'll send them an invite.";

    const { texts } = await says('Sam 905-555-0182');

    expect(texts[0]?.text).toMatch(LINE_SHOWN);
  });

  it('days after the ask a number answers nothing: the coach has it and the model is not asked', async () => {
    const { familyId } = await atTheCoparentStep('in_thread');
    walkReplies = [{ reply: OFFER }];
    await says('can you start a new group with Sam?');
    await closeTheWalk();
    await db.database
      .update(schema.channelMessages)
      .set({ sentAt: new Date(NOW.getTime() - 73 * 3_600_000) })
      .where(eq(schema.channelMessages.familyId, familyId));
    calls = [];

    const { handler } = await says('Sam 905-555-0182');

    expect(handler).not.toBe('co_parent_number');
    expect(coachTurns).toBe(1);
    expect(calls).toEqual([]);
  });

  it('a yes to their own group, with no ask on record, does not claim later numbers', async () => {
    await atTheCoparentStep(
      'in_thread',
      { coparentGroup: true, coparentGroupMode: 'existing' },
      true,
    );

    const { handler } = await says('Nana 905-555-0182');

    expect(handler).not.toBe('co_parent_number');
    expect(coachTurns).toBe(1);
  });

  async function numberIsAnsweredByHale(body: string, pipe: Pipe) {
    const { handler, texts } = await says(body, PARENT, pipe);
    expect(handler).toBe('co_parent_number');
    expect(coachTurns).toBe(0);
    expect(texts.length).toBeGreaterThan(0);
    expect(JSON.stringify(texts)).toContain('I never text anyone first');
    expect(JSON.stringify(posts).includes(FAMILY_PAGE)).toBe(pipe === 'imessage');
    expect(toTheCoParent()).toEqual([]);
    const asked = calls.at(-1);
    expect(asked?.payload.kind).toBe('add_co_parent');
    expect(asked?.payload.facts.link).toEqual(pipe === 'imessage' ? IS_THE_LINK : null);
    expect(JSON.stringify(asked)).not.toMatch(COPARENT_DIGITS);
    expect(await db.database.select().from(schema.caregiverInvites)).toEqual([]);
  }
});

describe('the add command, flag on', () => {
  for (const isGroup of [false, true]) {
    it(`add Sam as my partner${isGroup ? ' in a group' : ''}: the link or nothing, never "have them text me"`, async () => {
      await atTheCoparentStep('in_thread', { coparentGroup: true }, true);

      await says(
        'add Sam 905-555-0182 as my partner',
        PARENT,
        'imessage',
        isGroup ? 'chat-group-1' : CHAT,
        'iMessage',
        isGroup,
      );

      const asked = calls.at(-1);
      expect(asked?.payload.kind).toBe('add_co_parent');
      expect(asked?.payload.facts.link).toEqual(isGroup ? null : IS_THE_LINK);
      expect(asked?.system).toContain('Never say the other parent can just text you');
      expect(JSON.stringify(posts).includes(FAMILY_PAGE)).toBe(!isGroup);
      expect(toTheCoParent()).toEqual([]);
    });
  }

  for (const role of ['parent', 'the other parent', 'dad', 'mom', 'my ex', 'parent 2']) {
    it(`as ${role}: the model reads who it is, and is never told they can text Hale`, async () => {
      await atTheCoparentStep('in_thread', { coparentGroup: true }, true);

      await says(`add Sam 905-555-0182 as ${role}`);

      const asked = calls.at(-1);
      expect(asked?.payload.kind).toBe('add_co_parent');
      expect(asked?.payload.facts.otherParent).toBe('read_it');
      expect(asked?.payload.facts.words).toBe(
        role === 'parent 2' ? 'add Sam as parent' : `add Sam as ${role}`,
      );
      expect(asked?.system).not.toContain('texts you, Hale, themselves');
      expect(JSON.stringify(asked?.payload)).not.toMatch(COPARENT_DIGITS);
      expect(JSON.stringify(posts)).toContain(FAMILY_PAGE);
      expect(toTheCoParent()).toEqual([]);
    });
  }

  it('a word that may mean somebody else is told only that Hale cannot add them, and never the join link', async () => {
    otherParent = false;
    await atTheCoparentStep('in_thread', { coparentGroup: true }, true);

    const { texts } = await says('add Nana 905-555-0182 as parent');

    expect(texts.map((post) => post.text)).toEqual([
      "I never text anyone first. So I can't add them from here.",
    ]);
    expect(JSON.stringify(posts)).not.toContain(FAMILY_PAGE);
  });

  it('a draft that points at the Family page for somebody else is not sent', async () => {
    otherParent = false;
    pagePointer = true;
    await atTheCoparentStep('in_thread', { coparentGroup: true }, true);

    const { texts } = await says('add Nana 905-555-0182 as parent');

    expect(texts).toEqual([]);
    expect(pages.join('\n')).toContain('add_them_yourself_unwritten');
  });

  it('a page the reply does not point at is not left hanging under it', async () => {
    pagePointer = false;
    await atTheCoparentStep('in_thread', { coparentGroup: true }, true);

    const { texts } = await says('add Sam 905-555-0182 as dad');

    expect(texts).toEqual([]);
    expect(pages.join('\n')).toContain('add_them_yourself_unwritten');
  });

  for (const body of ['add Sam 905-555-0182 as my partner', 'Sam: 905-555-0182']) {
    it(`${JSON.stringify(body)}: a draft that offers a group is not sent, and the rewrite is`, async () => {
      groupDrafts = 1;
      await atTheCoparentStep('in_thread', TOLD_HALE_STARTS_IT, true);

      const { texts } = await says(body);

      expect(texts.map((post) => post.text)).toEqual([
        expect.stringMatching(/^I never text anyone first\. Send .* Family page\.\n/),
      ]);
      expect((calls.at(-1)?.payload.rejected as { problems: string[] }[])[0]?.problems).toEqual([
        'group_offered',
      ]);
    });

    it(`${JSON.stringify(body)}: two drafts that offer a group send nothing and page #ops`, async () => {
      groupDrafts = 2;
      await atTheCoparentStep('in_thread', TOLD_HALE_STARTS_IT, true);

      const { texts } = await says(body);

      expect(texts).toEqual([]);
      expect(pages.join('\n')).toContain('add_them_yourself_unwritten');
    });
  }

  it('as dad on SMS, where nothing works: no way is offered, and none is "text Hale"', async () => {
    const { parentUserId } = await atTheCoparentStep('in_thread', { coparentGroup: true }, true);
    await db.database
      .update(schema.channelMessages)
      .set({ channel: 'sms', providerChatId: null })
      .where(eq(schema.channelMessages.parentUserId, parentUserId));

    await says('add Sam 905-555-0182 as dad', PARENT, 'sms');

    expect(calls.at(-1)?.payload.kind).toBe('add_co_parent');
    expect(linkTold()).toBeNull();
    expect(JSON.stringify(posts)).not.toContain(FAMILY_PAGE);
  });

  it('a seat already filled takes the join link off', async () => {
    const { familyId } = await atTheCoparentStep('in_thread', { coparentGroup: true }, true);
    await seatACoParent(familyId);

    await says('add Sam 905-555-0182 as my partner');

    expect(linkTold()).toBeNull();
    expect(JSON.stringify(posts)).not.toContain(FAMILY_PAGE);
  });

  it('positive control: a caregiver keeps the reply main writes', async () => {
    await atTheCoparentStep('in_thread', { coparentGroup: true }, true);

    await says('add Nana 905-555-0182 as grandparent');

    expect(calls.at(-1)?.payload.kind).toBe('add_them_yourself');
    expect(calls.at(-1)?.system).toContain('the parent adds them to the family group chat');
    expect(JSON.stringify(posts)).not.toContain(FAMILY_PAGE);
  });
});

describe('the join link seats the other parent in this family', () => {
  it('their own first text through it: seated as co_parent, with no family of their own', async () => {
    const { familyId, parentUserId } = await atTheCoparentStep('in_thread');
    const { code } = await mintJoinInvite(db.database, {
      familyId,
      invitedByUserId: parentUserId,
      verbatimRequest: null,
      channelMessageId: null,
      now: NOW,
    });

    await says(`Hi (via ${code})`, COPARENT, 'imessage', 'chat-other-parent');

    const members = await db.database
      .select({ familyId: schema.familyMembers.familyId, role: schema.familyMembers.role })
      .from(schema.familyMembers);
    expect(members.filter((row) => row.role === 'co_parent')).toEqual([
      { familyId, role: 'co_parent' },
    ]);
    expect(await db.database.select({ id: schema.families.id }).from(schema.families)).toEqual([
      { id: familyId },
    ]);
  });

  it('positive control: the same first text without the link seats nobody here', async () => {
    const { familyId } = await atTheCoparentStep('in_thread');
    walkReplies = [{ reply: "Hey, it's Hale. What's your postal code?" }];

    await says('Hi', COPARENT, 'imessage', 'chat-other-parent');

    const members = await db.database
      .select({ familyId: schema.familyMembers.familyId, role: schema.familyMembers.role })
      .from(schema.familyMembers)
      .where(eq(schema.familyMembers.familyId, familyId));
    expect(members.map((row) => row.role)).toEqual(['primary_parent']);
  });
});
