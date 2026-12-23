import { type Database, schema } from '@hale/db';
import { and, eq } from 'drizzle-orm';
import { readParentLanguage } from '~/lib/channel/parent-language';
import { resolveReplyClient } from '~/lib/channel/reply-copy/client';
import { signupProviderHost } from './consent';
import { providerCredentialsEnabled } from './credentials/flag';
import { authorizedSignupEnabled } from './flag';
import { loginLinkExpiresAt } from './login-link/code';
import { mintFreshLoginLink } from './login-link/store';
import { type SignupLoginSaveReader, createSignupLoginSaveReader } from './login-save-reader';
import { asBubbles } from './plan/bubbles';
import { childFirstName, parentTimeZone } from './plan/conversation';
import { createProviderNoticeWriter } from './plan/notice-writer';
import { noticeOpensAt } from './plan/open-clock';
import type { PlanPrepFacts, PlanPrepWriter } from './plan/prep';
import { writePlanAudit } from './plan/store';
import { loadPendingOffers } from './store';
import type { SignupSession } from './types';

/**
 * A parent asked to save or update the login for a pending offer's site, before yes.
 *
 * The offer stays pending. Nothing is approved, no consent is stored, and no
 * Browser Use run starts. The parent types the credentials on the login page.
 * The later yes still answers the same offer.
 */

export type PendingLoginSaveResult =
  | { handled: false }
  | { handled: true; replies: string[]; offerId: string }
  | { handled: true; unsent: 'reply_unwritten' | 'link_unminted'; offerId: string };

export interface PendingLoginSaveDeps {
  reader?: SignupLoginSaveReader;
  writer?: PlanPrepWriter;
}

export interface PendingLoginSaveInput {
  familyId: string;
  parentUserId: string;
  body: string;
  now: Date;
  /** Only the parent's own thread. A group never gets a login link from this path. */
  privateThread: boolean;
}

function sessionLabelOf(
  sessions: readonly SignupSession[],
  proposedSessionId: string | null,
): string | null {
  if (proposedSessionId) {
    const named = sessions.find((session) => session.id === proposedSessionId);
    if (named) return named.label;
  }
  return sessions[0]?.label ?? null;
}

/**
 * Load this parent's pending offers and, when a model read says the text asks to
 * save or update that site's login, mint a `login_ask` link and return the
 * model-written line plus the link. Flags off, a group thread, no pending offer,
 * or a reading that is not a save request: nothing is minted.
 */
export async function answerPendingLoginSave(
  database: Database,
  input: PendingLoginSaveInput,
  deps: PendingLoginSaveDeps = {},
): Promise<PendingLoginSaveResult> {
  if (!input.privateThread) return { handled: false };
  if (!input.body.trim()) return { handled: false };
  if (!authorizedSignupEnabled(input.familyId) || !providerCredentialsEnabled()) {
    return { handled: false };
  }

  const pending = (await loadPendingOffers(database, input.familyId)).filter(
    (offer) => offer.parentUserId === input.parentUserId,
  );
  if (pending.length === 0) return { handled: false };

  const reader = deps.reader ?? createSignupLoginSaveReader(() => resolveReplyClient(undefined));
  let matched: (typeof pending)[number] | null = null;
  for (const offer of pending) {
    const host = signupProviderHost(offer.providerHost || new URL(offer.registrationUrl).hostname);
    const reading = await reader.read({
      text: input.body,
      host,
      activityLabel: offer.activityLabel,
    });
    if (reading?.save === true) {
      matched = offer;
      break;
    }
  }
  if (!matched) return { handled: false };

  const [row] = await database
    .select({
      planOpensAt: schema.authorizedSignupOffers.planOpensAt,
      planAlreadyOpen: schema.authorizedSignupOffers.planAlreadyOpen,
      registrationUrl: schema.authorizedSignupOffers.registrationUrl,
      sessions: schema.authorizedSignupOffers.sessions,
      proposedSessionId: schema.authorizedSignupOffers.proposedSessionId,
      childId: schema.authorizedSignupOffers.childId,
      status: schema.authorizedSignupOffers.status,
    })
    .from(schema.authorizedSignupOffers)
    .where(
      and(
        eq(schema.authorizedSignupOffers.id, matched.id),
        eq(schema.authorizedSignupOffers.familyId, input.familyId),
      ),
    )
    .limit(1);
  if (!row || row.status !== 'pending') return { handled: false };

  const host = signupProviderHost(
    matched.providerHost || new URL(matched.registrationUrl).hostname,
  );
  const sessionLabel = sessionLabelOf(row.sessions, row.proposedSessionId);
  const storedZone = await parentTimeZone(database, input.parentUserId);
  // offer-from-facts stores `now` in plan_opens_at when registration is already
  // open. That stamp is not a future opening, so the writer is given none.
  const futureOpen =
    row.planAlreadyOpen !== true &&
    row.planOpensAt != null &&
    row.planOpensAt.getTime() > input.now.getTime()
      ? row.planOpensAt
      : null;
  const opensAt = futureOpen
    ? noticeOpensAt(futureOpen, storedZone, row.registrationUrl, host)
    : null;
  const cardOpen =
    futureOpen && futureOpen.getTime() > loginLinkExpiresAt(input.now).getTime() ? opensAt : null;
  const facts: PlanPrepFacts = {
    kind: 'login_ask',
    childFirstName: await childFirstName(database, {
      familyId: input.familyId,
      childId: row.childId,
    }),
    opensAt,
    host,
    language: await readParentLanguage(database, {
      familyId: input.familyId,
      parentUserId: input.parentUserId,
    }),
    sessionLabel,
    loginCard: { sessionLabel, opensAt: cardOpen },
  };

  const writer = deps.writer ?? createProviderNoticeWriter(() => resolveReplyClient(undefined));
  const draft = await writer.write(facts);
  const written = draft ? asBubbles(draft.bubbles) : null;
  if (!draft || !written) {
    console.warn({ offerId: matched.id, code: 'unwritten' }, 'signup login save: not sent');
    return { handled: true, unsent: 'reply_unwritten', offerId: matched.id };
  }

  let minted: { url: string; id: string };
  try {
    minted = await mintFreshLoginLink(database, {
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      offerId: matched.id,
      providerHost: host,
      purpose: {
        kind: 'login_ask',
        sessionLabel,
        opensAt: cardOpen,
        card: draft.card,
      },
      now: input.now,
    });
  } catch (err) {
    console.warn(
      {
        offerId: matched.id,
        code: 'link_unminted',
        detail: err instanceof Error ? err.constructor.name : 'unknown',
      },
      'signup login save: link not minted',
    );
    return { handled: true, unsent: 'link_unminted', offerId: matched.id };
  }

  // A distinct notice kind: recording `login_ask` here would skip the later
  // day-before login ask after the parent says yes. A second save request
  // still mints a fresh link; the unique (offer, kind) row is already there.
  try {
    await database.insert(schema.providerLoginNotices).values({
      familyId: input.familyId,
      offerId: matched.id,
      providerHost: host,
      kind: 'login_save',
      sentAt: input.now,
    });
  } catch (err) {
    // A second save request still mints a fresh link. The unique (offer, kind)
    // row is already there. Any other write failure is not a duplicate.
    if (!isUniqueViolation(err)) throw err;
  }

  await writePlanAudit(database, {
    familyId: input.familyId,
    actor: input.parentUserId,
    offerId: matched.id,
    after: { step: 'login_save', host },
  });

  return {
    handled: true,
    replies: [...written, minted.url],
    offerId: matched.id,
  };
}

function isUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const direct = (err as { code?: string }).code;
  const cause = (err as { cause?: { code?: string } }).cause?.code;
  return direct === '23505' || cause === '23505';
}
