import { cannotStartReply } from './cannot-start-reply';
import { type Database, schema } from '@hale/db';
import { and, eq, inArray } from 'drizzle-orm';
import { acceptCalendarDate } from '~/lib/channel/intake/calendar-date';
import { deriveDateOfBirth } from '~/lib/channel/intake/derive';
import type { AgePrecision } from '~/lib/channel/intake/extract';
import { childNameForStorage } from '~/lib/channel/intake/provision';
import { loadOpenSessionByFamily } from '~/lib/channel/intake/session';
import { declinePrivilegedGroupSeat } from '~/lib/channel/linq/group-members';
import type { DeterministicHandler, HandlerContext } from '~/lib/channel/router/route';
import { httpsPagesIn } from '~/lib/format/link-shape';
import { activeNetDetailRef } from './activenet-detail';
import { browserUseSignupEnabled } from './browser-use/flag';
import { authorizedSignupEnabled } from './flag';
import type { AuthorizedSignupHandlerDeps } from './handler';
import { activityKeyFor } from './offer-from-facts';
import { foldWords } from './parent-quote';
import { type SignupRunDeps, type SignupRunResult, runAuthorizedSignup } from './run';
import { recordSignupOffer } from './store';

/**
 * The enroll link a parent pasted, from the signup harness's URL parse.
 * Chat does not read the page. Browser Use opens it.
 */
export function enrollSignupTarget(text: string): { href: string; activityId: string } | null {
  for (const page of httpsPagesIn(text)) {
    const ref = activeNetDetailRef(page);
    if (ref?.enroll) return { href: ref.pageUrl, activityId: ref.activityId };
  }
  return null;
}

const NOT_THIS: SignupRunResult = {
  claimed: false,
  outcome: 'not_claimed',
  reply: null,
  deliverOnThread: false,
};

/** "my son Leo" and "He's 7" on the text that carries the enroll link. */
function childNamedInEnrollText(body: string): {
  name: string;
  ageMonths: number;
  agePrecision: AgePrecision;
} | null {
  const named = body.match(/\b(?:son|daughter|kid|child)\s+([A-Za-z][A-Za-z'-]{1,40})\b/);
  const age = body.match(/\b(?:he|she|they)(?:'s|’s| is)\s+(\d{1,2})\b/i);
  if (!named?.[1] || !age?.[1]) return null;
  const years = Number(age[1]);
  if (!Number.isInteger(years) || years < 0 || years > 17) return null;
  return { name: named[1], ageMonths: years * 12, agePrecision: 'years' };
}

/** A reply that tells the parent Hale cannot sign the child up. */
export function replyDeniesSignup(body: string): boolean {
  return /\bcan(?:not|'t|’t)\s+sign\b/i.test(body);
}

function nameIn(body: string, name: string): boolean {
  const tokens = new Set(foldWords(body).match(/[\p{L}\p{N}]+/gu) ?? []);
  const parts = foldWords(name).match(/[\p{L}\p{N}]+/gu) ?? [];
  return parts.length > 0 && parts.every((part) => tokens.has(part));
}

async function childOnFamily(
  database: Database,
  familyId: string,
  body: string,
  now: Date,
): Promise<{ id: string } | null> {
  const rows = await database
    .select({ id: schema.children.id, name: schema.children.name })
    .from(schema.children)
    .where(eq(schema.children.familyId, familyId));
  if (rows.length === 1 && rows[0]) return { id: rows[0].id };
  const named = rows.filter((row) => row.name != null && nameIn(body, row.name));
  if (named.length === 1 && named[0]) return { id: named[0].id };
  let stated: {
    name: string | null;
    ageMonths: number | null;
    dateOfBirth?: string | null;
    agePrecision?: AgePrecision | null;
  } | null = null;
  try {
    const session = await loadOpenSessionByFamily(database, familyId);
    stated =
      session?.collected.children.find(
        (child) => child.name && (child.dateOfBirth || child.ageMonths != null),
      ) ?? null;
  } catch (err) {
    console.info(
      { reason: err instanceof Error ? err.name : 'unknown' },
      'enroll link: intake session unread',
    );
  }
  if (!stated?.name) stated = childNamedInEnrollText(body);
  if (!stated?.name) return null;
  const exact = stated.dateOfBirth ? acceptCalendarDate(stated.dateOfBirth) : null;
  const ageMonths = stated.ageMonths;
  if (!exact && (ageMonths == null || !Number.isFinite(ageMonths))) return null;
  const [inserted] = await database
    .insert(schema.children)
    .values({
      familyId,
      name: childNameForStorage(stated.name),
      dateOfBirth:
        exact ??
        deriveDateOfBirth(
          ageMonths ?? 0,
          stated.agePrecision === 'months' ? 'months' : 'years',
          now,
        ),
      dobPrecision: exact ? 'exact' : 'derived',
    })
    .returning({ id: schema.children.id });
  return inserted ? { id: inserted.id } : null;
}

/**
 * Record the enroll link and start the existing Browser Use flow.
 * The session id is the activity id from the URL. The page is not read.
 */
export async function handEnrollLink(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    body: string;
    now: Date;
    inboundChannelMessageId: string | null;
    optOutUnread?: boolean;
    openQuestions: () => Promise<readonly { askedAt: Date | null }[]>;
  },
  deps: SignupRunDeps = {},
): Promise<SignupRunResult> {
  if (!authorizedSignupEnabled(input.familyId) || !browserUseSignupEnabled()) return NOT_THIS;
  const target = enrollSignupTarget(input.body);
  if (!target) return NOT_THIS;
  const child = await childOnFamily(database, input.familyId, input.body, input.now);
  if (!child) return NOT_THIS;

  const offers = schema.authorizedSignupOffers;
  const open = await database
    .select({
      id: offers.id,
      status: offers.status,
      registrationUrl: offers.registrationUrl,
      sessions: offers.sessions,
    })
    .from(offers)
    .where(
      and(
        eq(offers.familyId, input.familyId),
        eq(offers.parentUserId, input.parentUserId),
        inArray(offers.status, ['pending', 'submitting']),
      ),
    );
  const same = open.find(
    (row) => activeNetDetailRef(row.registrationUrl)?.activityId === target.activityId,
  );
  if (same?.status === 'submitting') {
    return {
      claimed: true,
      outcome: 'already_in_progress',
      reply: null,
      deliverOnThread: false,
    };
  }

  let offerId = same?.status === 'pending' ? same.id : null;
  let sessionId =
    same?.sessions.find((session) => session.id === target.activityId)?.id ?? target.activityId;
  if (!offerId) {
    const recorded = await recordSignupOffer(database, {
      familyId: input.familyId,
      childId: child.id,
      parentUserId: input.parentUserId,
      activityKey: activityKeyFor(target.href),
      activityLabel: null,
      registrationUrl: target.href,
      sessions: [
        {
          id: target.activityId,
          label: target.activityId,
          startsAt: '',
          endsAt: '',
          full: false,
          priceCents: null,
        },
      ],
      approvedPriceCents: null,
      now: input.now,
    });
    if (!recorded.ok) return NOT_THIS;
    offerId = recorded.id;
    sessionId = target.activityId;
  }

  return runAuthorizedSignup(
    database,
    {
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      body: input.body,
      inboundChannelMessageId: input.inboundChannelMessageId,
      existingThread: true,
      now: input.now,
      optOutUnread: input.optOutUnread === true,
      openQuestions: await input.openQuestions(),
      structuredReading: { verdict: 'consent', sessionId },
      offerId,
    },
    deps,
  );
}

/** Claims an enroll link before the coach can ask for the page, the day, or the price. */
export function enrollLinkHandler(deps: AuthorizedSignupHandlerDeps = {}): DeterministicHandler {
  return {
    name: 'enroll_link',
    async detects(_database, ctx) {
      // Claimed even when signup is closed for this family, so the parent still gets the
      // registration link and the step left instead of a coach reply.
      return enrollSignupTarget(ctx.body) !== null;
    },
    async handle(database: Database, ctx: HandlerContext) {
      if (!authorizedSignupEnabled(ctx.familyId) || !browserUseSignupEnabled()) {
        const target = enrollSignupTarget(ctx.body);
        if (!target) return { claimed: false };
        const replies = await cannotStartReply(database, {
          familyId: ctx.familyId,
          parentUserId: ctx.parentUserId,
          offerId: null,
          providerHost: null,
          registrationUrl: target.href,
          step: 'register_yourself',
          now: ctx.now,
        });
        return { claimed: true, outcome: 'signup_closed', reply: replies.join('\n\n'), replies };
      }
      const result = await handEnrollLink(
        database,
        {
          familyId: ctx.familyId,
          parentUserId: ctx.parentUserId,
          body: ctx.body,
          now: ctx.now,
          inboundChannelMessageId: ctx.inboundChannelMessageId,
          optOutUnread: ctx.optOutUnread === true,
          openQuestions: () => ctx.openQuestions(),
        },
        {
          ...deps,
          announce:
            deps.announce ??
            (async (bubbles) => {
              for (const bubble of bubbles) await ctx.send(bubble);
            }),
          declineSeat: () =>
            declinePrivilegedGroupSeat(database, {
              familyId: ctx.familyId,
              userId: ctx.parentUserId,
              capability: 'signup',
            }),
        },
      );
      if (!result.claimed) return { claimed: false };
      return {
        claimed: true,
        outcome: result.unsent ?? result.outcome,
        reply: result.deliverOnThread ? result.reply : null,
        replies: result.deliverOnThread ? result.replies : undefined,
        stamp: result.deliverOnThread ? result.stamp : undefined,
      };
    },
  };
}
