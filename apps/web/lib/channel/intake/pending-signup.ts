import { type Database, schema } from '@hale/db';
import { and, desc, eq } from 'drizzle-orm';
import { declinePrivilegedGroupSeat } from '~/lib/channel/linq/group-members';
import type { Asked } from '~/lib/channel/router/open-questions';
import { loadLiveAsks } from '~/lib/signup/asks';
import { loadParkedOffer } from '~/lib/signup/auto-registration/persist';
import { authorizedSignupEnabled } from '~/lib/signup/flag';
import { type SignupRunDeps, type SignupRunResult, runAuthorizedSignup } from '~/lib/signup/run';
import { loadLastAsked, loadPendingOffers } from '~/lib/signup/store';
import { termsAskStamp } from '~/lib/signup/terms/store';
import type { TranscriptEntry } from './session';

/** True when this parent still has a live signup ask or a pending offer intake can answer. */
export async function intakeSignupAskOpen(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    now: Date;
    openQuestions: readonly Asked[];
  },
): Promise<boolean> {
  if (!authorizedSignupEnabled(input.familyId)) return false;
  const asks = await loadLiveAsks(database, input);
  if (asks.length > 0) return true;
  if (await loadParkedOffer(database, input)) return true;
  return (await loadPendingOffers(database, input.familyId)).some(
    (offer) => offer.parentUserId === input.parentUserId,
  );
}

/**
 * A parent still in cold-start onboarding can already hold a pending signup offer.
 * Later texts never reach the router, so a yes, a no, or an unclear answer is
 * handed to the same signup path the router uses. The consent model reads the
 * text. This module does not.
 */

/**
 * Intake recorded the offer and sent it, but never stamped it as asked. A bare
 * yes binds only the ask Hale last texted, and terms bind only once that send
 * is recorded. Stamp a pending offer whose registration URL already went out
 * in this session, so the same signup path can read the yes.
 */
export async function stampIntakeOffersAlreadySent(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    transcript: readonly TranscriptEntry[];
  },
): Promise<void> {
  if (!authorizedSignupEnabled(input.familyId)) return;
  const last = await loadLastAsked(database, {
    familyId: input.familyId,
    parentUserId: input.parentUserId,
  });
  if (last.status !== 'none') return;

  const sent = input.transcript
    .filter((entry) => entry.direction === 'out')
    .map((entry) => entry.body)
    .join('\n');
  if (!sent) return;

  const pending = (await loadPendingOffers(database, input.familyId)).filter(
    (offer) =>
      offer.parentUserId === input.parentUserId &&
      offer.lastAskedSeq == null &&
      sent.includes(offer.registrationUrl),
  );
  // Two unstamped offers cannot share one send: a bare yes would not know which.
  if (pending.length !== 1) return;

  const [outbound] = await database
    .select({ id: schema.channelMessages.id })
    .from(schema.channelMessages)
    .where(
      and(
        eq(schema.channelMessages.familyId, input.familyId),
        eq(schema.channelMessages.parentUserId, input.parentUserId),
        eq(schema.channelMessages.direction, 'out'),
      ),
    )
    .orderBy(desc(schema.channelMessages.sentAt))
    .limit(1);
  if (!outbound) return;

  try {
    const keep = await termsAskStamp(database, {
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      offerIds: pending.map((offer) => offer.id),
    })();
    await keep(outbound.id);
  } catch (err) {
    console.warn(
      {
        familyId: input.familyId,
        detail: err instanceof Error ? err.constructor.name : 'unknown',
      },
      'intake signup: offer already sent was not stamped',
    );
  }
}

/** Stamp an offer intake just sent, so the next bare yes can answer it and bind its terms. */
export async function stampIntakeOfferSend(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    offerId: string;
    channelMessageId: string | null;
  },
): Promise<void> {
  if (!input.channelMessageId) return;
  if (!authorizedSignupEnabled(input.familyId)) return;
  try {
    const keep = await termsAskStamp(database, {
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      offerIds: [input.offerId],
    })();
    await keep(input.channelMessageId);
  } catch (err) {
    console.warn(
      {
        offerId: input.offerId,
        detail: err instanceof Error ? err.constructor.name : 'unknown',
      },
      'intake signup: sent offer was not stamped',
    );
  }
}

/**
 * Hand this private-thread text to `runAuthorizedSignup`. Null or unclaimed:
 * the onboarding turn continues. Claimed: the caller sends the signup replies.
 */
export async function answerIntakeSignupTurn(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    body: string;
    inboundChannelMessageId: string | null;
    now: Date;
    privateThread: boolean;
    transcript: readonly TranscriptEntry[];
    openQuestions: readonly Asked[];
  },
  deps: SignupRunDeps = {},
): Promise<SignupRunResult | null> {
  if (!input.privateThread) return null;
  if (!authorizedSignupEnabled(input.familyId)) return null;

  const asks = await loadLiveAsks(database, {
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    now: input.now,
    openQuestions: input.openQuestions,
  });
  const pending = (await loadPendingOffers(database, input.familyId)).some(
    (offer) => offer.parentUserId === input.parentUserId,
  );
  const parked = await loadParkedOffer(database, {
    familyId: input.familyId,
    parentUserId: input.parentUserId,
  });
  if (asks.length === 0 && !pending && !parked) return null;

  await stampIntakeOffersAlreadySent(database, {
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    transcript: input.transcript,
  });

  return runAuthorizedSignup(
    database,
    {
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      body: input.body,
      inboundChannelMessageId: input.inboundChannelMessageId,
      existingThread: true,
      now: input.now,
      openQuestions: input.openQuestions,
    },
    {
      ...deps,
      declineSeat:
        deps.declineSeat ??
        (() =>
          declinePrivilegedGroupSeat(database, {
            familyId: input.familyId,
            userId: input.parentUserId,
            capability: 'signup',
          })),
    },
  );
}
