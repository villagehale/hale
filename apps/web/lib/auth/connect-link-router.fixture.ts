import type { Database } from '@hale/db';
import { loadReconcileView } from '~/lib/channel/reconcile/view';
import { createInboundBurst } from '~/lib/channel/router/burst';
import { createDisambiguationStore } from '~/lib/channel/router/disambiguation';
import { FakeReplyTransport, type ReplyTransport } from '~/lib/channel/router/reply-route';
import type { ChannelRouterDeps } from '~/lib/channel/router/route';
import { darkSideTurn } from '~/lib/channel/router/side-turn.fixture';
import {
  auditSmokeAlarmClaim,
  auditTurnLedger,
  loadInboundContext,
} from '~/lib/channel/router/wiring';
import { calendarOffersIdle } from '~/lib/integrations/calendar-offer-read';
import { FakeRateLimiter } from '~/lib/rate-limit/fake';
import { quietAckEtaPorts } from '~/lib/testing/ack-eta-ports';

const quiet = () => undefined;

/** The real router over pglite, with a scripted coach and the transport a test hands it. */
export function coachRouterDeps(
  database: Database,
  send: ReplyTransport['send'],
  coachReply: string,
): ChannelRouterDeps {
  const log = { info: quiet, warn: quiet, error: quiet };
  return {
    database,
    loadContext: loadInboundContext,
    transport: Object.assign(new FakeReplyTransport(), { send }),
    handlers: [],
    offDomain: { consider: async () => ({ status: 'in_domain', fallback: null }) },
    coach: {
      respond: async () => ({
        reply: coachReply,
        planOffer: null,
        activityPromise: null,
        spotWatch: null,
      }),
    },
    smokeAlarm: auditSmokeAlarmClaim(database),
    turns: auditTurnLedger(database),
    burst: createInboundBurst(database, {
      enabled: () => false,
      reader: { read: async () => ({ status: 'unavailable', reason: 'client_unavailable' }) },
      now: () => new Date(),
      sleep: async () => undefined,
      log,
    }),
    sideTurn: darkSideTurn(),
    apology: { compose: async () => ({ status: 'composed', reply: 'sorry' }) },
    holdingLine: { compose: async () => ({ status: 'composed', line: 'on it' }) },
    holdingTapback: { compose: async () => ({ status: 'composed', reaction: { type: 'like' } }) },
    ackEta: quietAckEtaPorts(),
    sendParentReaction: async () => ({ status: 'sent' }),
    floodLine: { compose: async () => ({ status: 'composed', line: 'later' }) },
    recordPlanOffer: async () => ({ status: 'recorded' }),
    recordCapabilityNotes: async () => ({ status: 'recorded', declined: 0, corrected: 0 }),
    recordActivityPromise: async () => ({ status: 'recorded', commitmentId: 'promise' }),
    questions: { open: async () => [] },
    replyResolver: { read: async () => ({ status: 'unresolved', reason: 'no_target' }) },
    calendarOffers: calendarOffersIdle,
    weekdayCareReader: { read: async () => ({ status: 'nothing_stated' }) },
    schoolBreakReplyReader: { read: async () => ({ status: 'nothing_stated' }) },
    recordSchoolBreak: async () => undefined,
    disambiguation: createDisambiguationStore(),
    reconcileView: loadReconcileView,
    claimShadow: { coachTurn: () => 'off', sweep: () => 'off', dispatch: () => 'off' },
    claimEnforcer: {
      enforces: () => false,
      read: async () => {
        throw new Error('the claim reader is not enforced here');
      },
    },
    recordStatedState: async () => ({ status: 'nothing_stated' }),
    weekdayCareAnswerTarget: async () => ({ status: 'no_open_ask' }),
    recordWeekdayCare: async (_db, input) => ({
      status: 'recorded',
      care: input.care,
      providerNamed: input.provider !== null,
    }),
    searchWeekdays: async () => ({ status: 'abstain', reason: 'not_configured' }),
    recordRegistrationWatch: async () => ({ status: 'recorded' }),
    armWatchedSpot: async () => ({ status: 'armed', spotId: 'spot' }),
    dispatchDeepResearch: async () => ({ status: 'enqueued' }),
    limiter: new FakeRateLimiter(() => Date.now()),
    now: () => new Date(),
    log,
  };
}
