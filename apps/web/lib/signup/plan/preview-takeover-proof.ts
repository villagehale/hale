import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { type Database, schema } from '@hale/db';
import { and, eq } from 'drizzle-orm';
import { parseLinqWebhook } from '~/lib/channel/linq/payload';
import { LINQ_WEBHOOK_VERSION } from '~/lib/channel/linq/signature';
import { readCapturedSends } from '~/lib/channel/preview-capture-store';
import { previewFakeInboundRefusal } from '~/lib/channel/preview-fake-inbound';
import { resolveReplyClient } from '~/lib/channel/reply-copy/client';
import { isSyntheticProbeNumber, normalizePhoneE164 } from '~/lib/channels/phone';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { decryptString, encryptString } from '~/lib/crypto/string-cipher';
import { db } from '~/lib/db';
import { createSignupApprovalAskWriter } from '../approval-ask';
import { storeProviderSession } from '../browser-use/vault';
import { createSignupOutcomeWriter } from '../outcome-reply';
import { considerSignupReaction } from '../signal';
import { recordSignupOffer } from '../store';
import {
  SIGNUP_TEST_FORM_PATH,
  SIGNUP_TEST_SESSIONS,
  type SignupTestChallenge,
  type SignupTestVariant,
  signupTestStorageState,
} from '../test-form';
import {
  deliverSignupApprovalNote,
  signupPlanDepsFromEnv,
  signupPlanPrepDepsFromEnv,
} from './notice';
import { runDueSignupPlans } from './run';
import { approveSignupPlan } from './store';

/**
 * VIL-718 preview proof only. A fake +1 437-555 family, a Harbor Rec plan on this
 * deployment's own test form, and the real plan sweep. Production answers 404.
 * The door never returns a Browser Use live view or a cookie.
 */

const MARK = 'Preview takeover';
const LIVE_VIEW = /https?:\/\/[^\s)"']*browser-use\.com[^\s)"']*/gi;
const WSS = /wss?:\/\/[^\s)"']+/gi;

export type TakeoverProofCase = 'signin' | 'code' | 'passkey' | 'captcha';

const CASES: readonly TakeoverProofCase[] = ['signin', 'code', 'passkey', 'captcha'];

export function previewTakeoverProofRefusal(env: Record<string, string | undefined> = process.env) {
  return previewFakeInboundRefusal(env);
}

function authorized(req: Request, env: Record<string, string | undefined>): boolean {
  const secret = (env.PREVIEW_FAKE_INBOUND_SECRET ?? '').trim();
  const header = req.headers.get('authorization') ?? '';
  const given = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!secret || !given) return false;
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(secret), digest(given));
}

/**
 * The deployment-protection cookie, when the proof caller passes one. It lets the
 * cloud browser open this Preview. Never a password, never returned, never logged.
 */
export function proofStorageState(
  host: string,
  kind: TakeoverProofCase,
  protectionCookie: string | null,
) {
  const state = signupTestStorageState(
    host,
    kind === 'signin' ? 'expired' : 'signed-in',
    challengeFor(kind),
  ) as {
    cookies: Array<{
      name: string;
      value: string;
      domain: string;
      path: string;
      expires: number;
      httpOnly: boolean;
      secure: boolean;
      sameSite: 'Lax';
    }>;
    origins: unknown[];
  };
  const token = (protectionCookie ?? '').trim();
  if (!token || token.length > 2000 || /\s/.test(token)) return state;
  return {
    ...state,
    cookies: [
      ...state.cookies,
      {
        name: '_vercel_jwt',
        value: token,
        domain: host,
        path: '/',
        expires: -1,
        httpOnly: true,
        secure: true,
        sameSite: 'Lax' as const,
      },
    ],
  };
}

/** Drops Browser Use live-view URLs and websocket addresses. A Hale `/l/` card link stays. */
export function redactLiveViews(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.replace(LIVE_VIEW, '[redacted-live-view]').replace(WSS, '[redacted-socket]');
  }
  if (Array.isArray(value)) return value.map((item) => redactLiveViews(item));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, redactLiveViews(item)]),
    );
  }
  return value;
}

function proofPhone(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const phone = normalizePhoneE164(raw);
  return phone && isSyntheticProbeNumber(phone) ? phone : null;
}

function proofCase(raw: unknown): TakeoverProofCase | null {
  return CASES.includes(raw as TakeoverProofCase) ? (raw as TakeoverProofCase) : null;
}

function challengeFor(kind: TakeoverProofCase): SignupTestChallenge | null {
  if (kind === 'signin') return null;
  return kind;
}

async function ownedFamily(database: Database, familyId: string): Promise<boolean> {
  const [family] = await database
    .select({ displayName: schema.families.displayName })
    .from(schema.families)
    .where(eq(schema.families.id, familyId))
    .limit(1);
  if (!family?.displayName.startsWith(`${MARK} `)) return false;
  const [channel] = await database
    .select({ phone: schema.parentChannels.phoneE164Encrypted })
    .from(schema.parentChannels)
    .where(eq(schema.parentChannels.familyId, familyId))
    .limit(1);
  if (!channel) return false;
  try {
    return isSyntheticProbeNumber(decryptString(channel.phone));
  } catch {
    return false;
  }
}

async function seedProofFamily(
  database: Database,
  input: {
    phone: string;
    kind: TakeoverProofCase;
    origin: string;
    now: Date;
    protectionCookie: string | null;
  },
) {
  const host = new URL(input.origin).hostname;
  const registrationUrl = `${input.origin}${SIGNUP_TEST_FORM_PATH}/register`;
  const session = SIGNUP_TEST_SESSIONS[1];
  const [family] = await database
    .insert(schema.families)
    .values({
      displayName: `${MARK} ${input.kind} ${input.phone}`,
      provinceOrState: 'ON',
      city: 'Toronto',
      postalCode: 'M5V',
    })
    .returning({ id: schema.families.id });
  if (!family) throw new Error('family not stored');
  const [parent] = await database
    .insert(schema.users)
    .values({
      email: `preview-takeover-${input.phone.slice(1)}@example.test`,
      name: 'Preview Parent',
    })
    .returning({ id: schema.users.id });
  if (!parent) throw new Error('parent not stored');
  await database.insert(schema.familyMembers).values({
    familyId: family.id,
    userId: parent.id,
    role: 'primary_parent',
  });
  await database.insert(schema.parentChannels).values({
    userId: parent.id,
    familyId: family.id,
    kind: 'sms',
    phoneE164Encrypted: encryptString(input.phone),
    phoneE164Hash: phoneBlindIndex(input.phone),
    verifiedAt: input.now,
  });
  const dob = new Date(input.now);
  dob.setMonth(dob.getMonth() - 40);
  const [child] = await database
    .insert(schema.children)
    .values({
      familyId: family.id,
      name: 'Pip',
      dateOfBirth: dob.toISOString().slice(0, 10),
      dobPrecision: 'derived',
    })
    .returning({ id: schema.children.id });
  if (!child) throw new Error('child not stored');
  const offer = await recordSignupOffer(database, {
    familyId: family.id,
    childId: child.id,
    parentUserId: parent.id,
    activityKey: 'harbor-rec-swim',
    activityLabel: 'Parent and Tot Swim',
    registrationUrl,
    sessions: [
      {
        id: session.id,
        label: session.label,
        startsAt: session.startsAt,
        endsAt: session.endsAt,
        full: session.full,
        priceCents: session.priceCents,
      },
    ],
    approvedPriceCents: null,
    now: input.now,
  });
  if (!offer.ok) return { ok: false as const, reason: offer.reason };
  const approved = await approveSignupPlan(database, {
    offerId: offer.id,
    familyId: family.id,
    parentUserId: parent.id,
    messageId: `preview-takeover-${randomUUID()}`,
    choiceIds: [session.id],
    maxPriceCents: 10000,
    opensAt: new Date(input.now.getTime() + 60_000),
    waiverAccepted: true,
    now: input.now,
  });
  if (!approved.ok) return { ok: false as const, reason: approved.reason };
  await database
    .update(schema.authorizedSignupOffers)
    .set({ planOpensAt: new Date(input.now.getTime() - 1000), updatedAt: input.now })
    .where(
      and(
        eq(schema.authorizedSignupOffers.id, offer.id),
        eq(schema.authorizedSignupOffers.familyId, family.id),
      ),
    );
  const stored = await storeProviderSession(database, {
    familyId: family.id,
    parentUserId: parent.id,
    providerHost: host,
    storageState: proofStorageState(host, input.kind, input.protectionCookie),
    capturedAt: input.now,
  });
  if (!stored.ok) return { ok: false as const, reason: stored.reason };
  return {
    ok: true as const,
    familyId: family.id,
    offerId: offer.id,
    host,
    registrationUrl,
  };
}

function postgresCode(err: unknown): string {
  if (!err || typeof err !== 'object') return '';
  if ('code' in err && typeof err.code === 'string') return err.code;
  if ('cause' in err) return postgresCode(err.cause);
  return '';
}

async function costs(database: Database, familyId: string) {
  try {
    const rows = await database
      .select({
        offerId: schema.browserUseSpend.offerId,
        costUsd: schema.browserUseSpend.costUsd,
        settledAt: schema.browserUseSpend.settledAt,
      })
      .from(schema.browserUseSpend)
      .innerJoin(
        schema.authorizedSignupOffers,
        eq(schema.browserUseSpend.offerId, schema.authorizedSignupOffers.id),
      )
      .where(eq(schema.authorizedSignupOffers.familyId, familyId));
    return {
      ledger: 'read' as const,
      rows: rows.map((row) => ({
        offerId: row.offerId,
        costUsd: row.costUsd,
        settled: row.settledAt !== null,
      })),
    };
  } catch (err) {
    // Preview's branch can be behind the spend ledger. The sweep result still stands.
    if (postgresCode(err) === '42P01') return { ledger: 'missing' as const, rows: [] };
    throw err;
  }
}

async function sweepOne(database: Database, familyId: string) {
  const previous = process.env.REGISTRATION_PLAN_RUN_FAMILIES;
  process.env.REGISTRATION_PLAN_RUN_FAMILIES = familyId;
  try {
    const result = await runDueSignupPlans(
      database,
      { now: new Date() },
      signupPlanDepsFromEnv(database),
    );
    return { ...result, spend: await costs(database, familyId) };
  } finally {
    // An empty list is the unset list: every family. Restoring '' puts that back.
    process.env.REGISTRATION_PLAN_RUN_FAMILIES = previous ?? '';
  }
}

async function expireCard(database: Database, familyId: string) {
  const [offer] = await database
    .select({
      id: schema.authorizedSignupOffers.id,
      resume: schema.authorizedSignupOffers.planResume,
    })
    .from(schema.authorizedSignupOffers)
    .where(
      and(
        eq(schema.authorizedSignupOffers.familyId, familyId),
        eq(schema.authorizedSignupOffers.status, 'submitting'),
      ),
    )
    .limit(1);
  const resume = offer?.resume;
  if (!offer || resume?.phase !== 'takeover' || resume.doneAt) return { ok: false as const };
  const past = new Date(Date.now() - 1000);
  await database
    .update(schema.authorizedSignupOffers)
    .set({
      planLeaseUntil: past,
      planResume: { ...resume, expiresAt: past.toISOString() },
      updatedAt: past,
    })
    .where(
      and(
        eq(schema.authorizedSignupOffers.id, offer.id),
        eq(schema.authorizedSignupOffers.familyId, familyId),
      ),
    );
  await database
    .update(schema.providerLoginLinks)
    .set({ expiresAt: past })
    .where(
      and(
        eq(schema.providerLoginLinks.id, resume.loginLinkId),
        eq(schema.providerLoginLinks.familyId, familyId),
      ),
    );
  return { ok: true as const, offerId: offer.id };
}

// ---------------------------------------------------------------------------------------
// PROOF-ONLY (VIL-927 E2E, 2026-12-03). The one-shot ask, a Linq tapback, and the run.
// ---------------------------------------------------------------------------------------

type AskVariant = 'plain' | SignupTestVariant;

function askVariant(raw: unknown): AskVariant | null {
  return raw === 'plain' || raw === 'full' || raw === 'price' ? raw : null;
}

function askStorageState(host: string, variant: AskVariant, protectionCookie: string | null) {
  const state = signupTestStorageState(
    host,
    'signed-in',
    null,
    variant === 'plain' ? null : variant,
  ) as { cookies: Array<Record<string, unknown>>; origins: unknown[] };
  const token = (protectionCookie ?? '').trim();
  if (!token || token.length > 2000 || /\s/.test(token)) return state;
  return {
    ...state,
    cookies: [
      ...state.cookies,
      {
        name: '_vercel_jwt',
        value: token,
        domain: host,
        path: '/',
        expires: -1,
        httpOnly: true,
        secure: true,
        sameSite: 'Lax' as const,
      },
    ],
  };
}

async function seedAskFamily(
  database: Database,
  input: {
    phone: string;
    variant: AskVariant;
    origin: string;
    now: Date;
    protectionCookie: string | null;
  },
) {
  const host = new URL(input.origin).hostname;
  const registrationUrl = `${input.origin}${SIGNUP_TEST_FORM_PATH}/register`;
  const session = SIGNUP_TEST_SESSIONS[1];
  const [family] = await database
    .insert(schema.families)
    .values({
      displayName: `${MARK} ask-${input.variant} ${input.phone}`,
      provinceOrState: 'ON',
      city: 'Toronto',
      postalCode: 'M5V 2T6',
    })
    .returning({ id: schema.families.id });
  if (!family) throw new Error('family not stored');
  const [parent] = await database
    .insert(schema.users)
    .values({
      email: `preview-ask-${input.phone.slice(1)}-${Date.now()}@example.test`,
      name: 'Preview Parent',
    })
    .returning({ id: schema.users.id });
  if (!parent) throw new Error('parent not stored');
  await database.insert(schema.familyMembers).values({
    familyId: family.id,
    userId: parent.id,
    role: 'primary_parent',
  });
  await database.insert(schema.parentChannels).values({
    userId: parent.id,
    familyId: family.id,
    kind: 'sms',
    phoneE164Encrypted: encryptString(input.phone),
    phoneE164Hash: phoneBlindIndex(input.phone),
    verifiedAt: input.now,
  });
  const dob = new Date(input.now);
  dob.setMonth(dob.getMonth() - 40);
  const [child] = await database
    .insert(schema.children)
    .values({
      familyId: family.id,
      name: 'Pip',
      dateOfBirth: dob.toISOString().slice(0, 10),
      dobPrecision: 'derived',
    })
    .returning({ id: schema.children.id });
  if (!child) throw new Error('child not stored');
  const offer = await recordSignupOffer(database, {
    familyId: family.id,
    childId: child.id,
    parentUserId: parent.id,
    activityKey: `harbor-rec-swim-${input.variant}`,
    activityLabel: 'Parent and Tot Swim',
    registrationUrl,
    sessions: [
      {
        id: session.id,
        label: session.label,
        startsAt: session.startsAt,
        endsAt: session.endsAt,
        full: false,
        priceCents: session.priceCents,
      },
    ],
    approvedPriceCents: null,
    now: input.now,
  });
  if (!offer.ok) return { ok: false as const, reason: offer.reason };
  const stored = await storeProviderSession(database, {
    familyId: family.id,
    parentUserId: parent.id,
    providerHost: host,
    storageState: askStorageState(host, input.variant, input.protectionCookie),
    capturedAt: input.now,
  });
  if (!stored.ok) return { ok: false as const, reason: stored.reason };
  const sent = await sendAsk(database, {
    familyId: family.id,
    parentUserId: parent.id,
    offerId: offer.id,
    moment: 'ask',
    now: input.now,
  });
  return {
    ok: true as const,
    familyId: family.id,
    offerId: offer.id,
    host,
    registrationUrl,
    ask: sent,
    offer: await offerState(database, family.id),
  };
}

async function sendAsk(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    offerId: string;
    moment: 'ask';
    now: Date;
  },
) {
  const [row] = await database
    .select()
    .from(schema.authorizedSignupOffers)
    .where(eq(schema.authorizedSignupOffers.id, input.offerId))
    .limit(1);
  if (!row) return { sent: 'absent' as const, bubbles: [] };
  const writer = createSignupApprovalAskWriter(() => resolveReplyClient(undefined));
  const draft = await writer.write({
    moment: input.moment,
    childFirstName: 'Pip',
    activityLabel: row.activityLabel,
    sessions: row.sessions.map((session) => ({
      label: session.label,
      startsAt: session.startsAt,
      endsAt: session.endsAt,
      priceCents: session.priceCents,
      full: session.full,
    })),
    shownPriceCents: row.sessions[0]?.priceCents ?? null,
    registrationUrl: row.registrationUrl,
    language: null,
    waitlist: false,
  });
  if (!draft) return { sent: 'unwritten' as const, bubbles: [] };
  const { transport } = signupPlanPrepDepsFromEnv(database);
  const sent = await deliverSignupApprovalNote(database, transport, {
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    bubbles: draft.bubbles,
    link: draft.attachLink ? row.registrationUrl : null,
    dedupeKey: `proof-ask:${input.offerId}:${input.now.getTime()}`,
    now: input.now,
    offerIds: [input.offerId],
    ask: true,
  });
  return { sent, bubbles: draft.bubbles, attachLink: draft.attachLink };
}

async function offerState(database: Database, familyId: string) {
  const offers = schema.authorizedSignupOffers;
  const rows = await database
    .select({
      id: offers.id,
      status: offers.status,
      sessions: offers.sessions,
      askProviderMessageIds: offers.askProviderMessageIds,
      proposedSessionId: offers.proposedSessionId,
      shownPriceCents: offers.shownPriceCents,
      approvedPriceCents: offers.approvedPriceCents,
      authorizingMessageId: offers.authorizingMessageId,
      replyBy: offers.replyBy,
    })
    .from(offers)
    .where(eq(offers.familyId, familyId));
  const audits = await database
    .select({
      action: schema.auditLog.actionTaken,
      after: schema.auditLog.after,
      at: schema.auditLog.occurredAt,
    })
    .from(schema.auditLog)
    .where(eq(schema.auditLog.familyId, familyId));
  return {
    offers: rows,
    audits: audits
      .filter((row) => row.action === 'authorized_signup_step')
      .sort((a, b) => a.at.getTime() - b.at.getTime())
      .map((row) => row.after),
    spend: await costs(database, familyId),
  };
}

async function reactOnce(
  database: Database,
  input: {
    familyId: string;
    phone: string;
    messageId: string;
    reactionType: string;
    event: string;
  },
) {
  const parsed = parseLinqWebhook(
    {
      webhook_version: LINQ_WEBHOOK_VERSION,
      event_type: input.event,
      data: {
        chat_id: `preview-chat-direct-${input.phone.slice(-4)}`,
        message_id: input.messageId,
        reaction_type: input.reactionType,
        from: input.phone,
        is_from_me: false,
      },
    },
    new Date(),
  );
  if (parsed.kind !== 'signal') return { ok: false as const, reason: 'unparsed', parsed };
  const written: Array<{ outcome: string; linkIs: unknown; text: string | null }> = [];
  const inner = createSignupOutcomeWriter(() => resolveReplyClient(undefined));
  const started = Date.now();
  const response = await considerSignupReaction(database, parsed.signal, new Date(), {
    log: console,
    countOutcome: async () => undefined,
    // The Linq door arms typing (true). There is no Linq on this Preview, so it stays off.
    typing: false,
    outcomeWriter: {
      async write(facts) {
        const text = await inner.write(facts);
        written.push({ outcome: facts.outcome, linkIs: facts.linkIs, text });
        return text;
      },
    },
  });
  return {
    ok: true as const,
    ms: Date.now() - started,
    handled: response !== null,
    response: response ? await response.json() : null,
    written,
    offer: await offerState(database, input.familyId),
  };
}

function json(body: unknown, status = 200): Response {
  return Response.json(redactLiveViews(body), { status });
}

export async function handlePreviewTakeoverProof(
  req: Request,
  env: Record<string, string | undefined> = process.env,
): Promise<Response> {
  const refused = previewTakeoverProofRefusal(env);
  if (refused || !authorized(req, env)) return new Response(null, { status: 404 });
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json({ ok: false, reason: 'body' }, 400);
  }
  if (!body || typeof body !== 'object') return json({ ok: false, reason: 'body' }, 400);
  const action = 'action' in body ? body.action : null;
  const database = db();
  if (action === 'seed') {
    const phone = proofPhone('phone' in body ? body.phone : null);
    const kind = proofCase('case' in body ? body.case : null);
    if (!phone || !kind) return json({ ok: false, reason: 'phone_or_case' }, 400);
    const origin = new URL(req.url).origin;
    const protectionCookie =
      'protectionCookie' in body && typeof body.protectionCookie === 'string'
        ? body.protectionCookie
        : null;
    const seeded = await seedProofFamily(database, {
      phone,
      kind,
      origin,
      protectionCookie,
      now: new Date(),
    });
    return json(seeded, seeded.ok ? 200 : 409);
  }
  if (action === 'askSeed') {
    const phone = proofPhone('phone' in body ? body.phone : null);
    const variant = askVariant('variant' in body ? body.variant : null);
    if (!phone || !variant) return json({ ok: false, reason: 'phone_or_variant' }, 400);
    const protectionCookie =
      'protectionCookie' in body && typeof body.protectionCookie === 'string'
        ? body.protectionCookie
        : null;
    const seeded = await seedAskFamily(database, {
      phone,
      variant,
      origin: new URL(req.url).origin,
      protectionCookie,
      now: new Date(),
    });
    return json(seeded, seeded.ok ? 200 : 409);
  }
  const familyId = 'familyId' in body && typeof body.familyId === 'string' ? body.familyId : '';
  if (action === 'read') {
    const phone = proofPhone('phone' in body ? body.phone : null);
    if (!phone) return json({ ok: false, reason: 'phone' }, 400);
    const sends = await readCapturedSends(database, phone);
    return json({
      ok: true,
      sends: sends.map((row) => ({
        body: row.body,
        capturedAt:
          row.capturedAt instanceof Date ? row.capturedAt.toISOString() : String(row.capturedAt),
        decorations: row.decorations,
      })),
    });
  }
  if (!familyId || !(await ownedFamily(database, familyId))) {
    return json({ ok: false, reason: 'family' }, 404);
  }
  if (action === 'sweep') return json({ ok: true, ...(await sweepOne(database, familyId)) });
  if (action === 'expire') return json(await expireCard(database, familyId));
  if (action === 'state') return json({ ok: true, ...(await offerState(database, familyId)) });
  if (action === 'react') {
    const phone = proofPhone('phone' in body ? body.phone : null);
    const messageId =
      'messageId' in body && typeof body.messageId === 'string' ? body.messageId : '';
    const reactionType =
      'reactionType' in body && typeof body.reactionType === 'string' ? body.reactionType : 'like';
    const event =
      'event' in body && body.event === 'reaction.removed' ? 'reaction.removed' : 'reaction.added';
    if (!phone || !messageId) return json({ ok: false, reason: 'phone_or_message' }, 400);
    return json(await reactOnce(database, { familyId, phone, messageId, reactionType, event }));
  }
  return json({ ok: false, reason: 'action' }, 400);
}
