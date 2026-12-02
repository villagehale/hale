import type { Database } from '@hale/db';
import { declinePrivilegedGroupSeat } from '~/lib/channel/linq/group-members';
import type {
  DeterministicHandler,
  HandlerContext,
  HandlerVerdict,
} from '~/lib/channel/router/route';
import { loadLiveAsks } from './asks';
import { AUTHORIZED_SIGNUP_TEMPLATE_KEY } from './copy';
import { authorizedSignupEnabled } from './flag';
import type { GroupSignupDelivery } from './report';
import { type SignupRunDeps, runAuthorizedSignup } from './run';
import { loadLastAsked } from './store';
import type { SignupBrowser } from './types';

export interface AuthorizedSignupHandlerDeps
  extends Pick<
    SignupRunDeps,
    'consentReader' | 'outcomeWriter' | 'planReader' | 'planWriter' | 'takeBackReader'
  > {
  browser?: SignupBrowser | null;
  deliverGroup?: (input: GroupSignupDelivery) => Promise<'sent' | 'failed' | 'already_sent'>;
}

/**
 * Claims a reply to a pending sign-up offer when the consent model reads it as
 * consent, a refusal, or unclear (with a clarifying question). Anything else,
 * or an unreadable read, stays with the handlers after this one. This handler sits
 * before the registration reader, which also claims messages it cannot read,
 * and before the name capture and the evening check-in.
 */
export function authorizedSignupHandler(
  deps: AuthorizedSignupHandlerDeps = {},
): DeterministicHandler {
  return {
    name: 'authorized_signup',
    // Any live ask of theirs: which one a text answers is the consent model's to read, so
    // which ask is the newest does not matter here.
    async detects(database, ctx) {
      if (!authorizedSignupEnabled(ctx.familyId)) return false;
      const asks = await loadLiveAsks(database, {
        familyId: ctx.familyId,
        parentUserId: ctx.parentUserId,
        now: ctx.now,
        openQuestions: [],
      });
      return asks.length > 0;
    },
    // Hale's last text about any of their asks, live or not, as `loadLiveAsks` ranks it.
    async offListAsks(database, ctx) {
      if (!authorizedSignupEnabled(ctx.familyId)) return [];
      const last = await loadLastAsked(database, ctx);
      if (last.status === 'none') return [];
      return [{ askedAt: last.status === 'asked' ? last.askedAt : null }];
    },
    async handle(database: Database, ctx: HandlerContext): Promise<HandlerVerdict> {
      const result = await runAuthorizedSignup(
        database,
        {
          familyId: ctx.familyId,
          parentUserId: ctx.parentUserId,
          body: ctx.body,
          inboundChannelMessageId: ctx.inboundChannelMessageId,
          existingThread: true,
          now: ctx.now,
          optOutUnread: ctx.optOutUnread === true,
          openQuestions: await ctx.openQuestions(),
        },
        {
          ...deps,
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
        templateKey: AUTHORIZED_SIGNUP_TEMPLATE_KEY,
      };
    },
  };
}
