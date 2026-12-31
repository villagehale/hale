import type { Database } from '@hale/db';
import { declinePrivilegedGroupSeat } from '~/lib/channel/linq/group-members';
import type {
  DeterministicHandler,
  HandlerContext,
  HandlerVerdict,
} from '~/lib/channel/router/route';
import { type AskStop, loadLiveAsks } from './asks';
import { loadParkedOffer } from './auto-registration/persist';
import { AUTHORIZED_SIGNUP_TEMPLATE_KEY } from './copy';
import { authorizedSignupEnabled } from './flag';
import type { GroupSignupDelivery } from './report';
import {
  type SignupRunDeps,
  type SignupRunInput,
  type SignupRunResult,
  runAuthorizedSignup,
} from './run';
import { loadLastAsked } from './store';
import type { SignupBrowser } from './types';

export interface AuthorizedSignupHandlerDeps
  extends Pick<
    SignupRunDeps,
    | 'consentReader'
    | 'outcomeWriter'
    | 'planReader'
    | 'planWriter'
    | 'takeBackReader'
    | 'approvalAsk'
    | 'announce'
    | 'quiet'
    | 'browserUseSignup'
    | 'transport'
  > {
  browser?: SignupBrowser | null;
  deliverGroup?: (input: GroupSignupDelivery) => Promise<'sent' | 'failed' | 'already_sent'>;
}

export interface SignupSignalApproval {
  familyId: string;
  parentUserId: string;
  /** Empty. A tapback stores no fake "yes" in the ledger. */
  body: string;
  inboundChannelMessageId: string | null;
  now: Date;
  structuredReading: NonNullable<SignupRunInput['structuredReading']>;
  askSurface: 'tapback' | 'poll';
  offerId: string;
  approvedByFirstName?: string | null;
  existingThread?: boolean;
  replyTo?: SignupRunInput['replyTo'];
}

/**
 * Claims a reply to a pending sign-up offer when the consent model reads it as
 * consent, a refusal, or unclear (with a clarifying question). Anything else,
 * or an unreadable read, stays with the handlers after this one. This handler sits
 * before the registration reader, which also claims messages it cannot read,
 * and before the name capture and the evening check-in.
 */
const ASK_STOPS: readonly AskStop[] = [
  'plan_unread',
  'plan_unnamed',
  'signup_unread',
  'signup_unnamed',
];

function signupAskStopped(outcome: string): boolean {
  return (ASK_STOPS as readonly string[]).includes(outcome);
}

export function authorizedSignupHandler(
  deps: AuthorizedSignupHandlerDeps = {},
): DeterministicHandler & {
  approveSignal(database: Database, input: SignupSignalApproval): Promise<SignupRunResult>;
} {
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
      if (asks.length > 0) return true;
      return (
        (await loadParkedOffer(database, {
          familyId: ctx.familyId,
          parentUserId: ctx.parentUserId,
        })) !== null
      );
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
          ...(ctx.optOutUnreadBodies ? { optOutUnreadBodies: ctx.optOutUnreadBodies } : {}),
          ...(ctx.burstSize ? { burstSize: ctx.burstSize } : {}),
          openQuestions: await ctx.openQuestions(),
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
      if (!result.claimed) {
        // The coach answers, and the router must know this Yes moved no ask.
        return signupAskStopped(result.outcome)
          ? { claimed: false, signupAskStopped: true }
          : { claimed: false };
      }
      return {
        claimed: true,
        outcome: result.unsent ?? result.outcome,
        reply: result.deliverOnThread ? result.reply : null,
        replies: result.deliverOnThread ? result.replies : undefined,
        stamp: result.deliverOnThread ? result.stamp : undefined,
        templateKey: AUTHORIZED_SIGNUP_TEMPLATE_KEY,
        ...(result.outcome === 'plan_approved' && result.offerId
          ? { approvedStartOfferId: result.offerId }
          : {}),
      };
    },
    async approveSignal(database, input) {
      return runAuthorizedSignup(
        database,
        {
          familyId: input.familyId,
          parentUserId: input.parentUserId,
          body: input.body,
          inboundChannelMessageId: input.inboundChannelMessageId,
          existingThread: input.existingThread ?? true,
          now: input.now,
          structuredReading: input.structuredReading,
          askSurface: input.askSurface,
          offerId: input.offerId,
          ...(input.approvedByFirstName ? { approvedByFirstName: input.approvedByFirstName } : {}),
          ...(input.replyTo ? { replyTo: input.replyTo } : {}),
        },
        {
          ...deps,
          declineSeat: () =>
            declinePrivilegedGroupSeat(database, {
              familyId: input.familyId,
              userId: input.parentUserId,
              capability: 'signup',
            }),
        },
      );
    },
  };
}
