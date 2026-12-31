import { acceptCatalogWindow } from '~/lib/channel/activity/catalog-keyword';
import type { OnboardingCapture } from './onboarding-turn';
import { threadOnboardingV2Enabled } from './thread-onboarding-v2';

export type FindReplaceCapture = Pick<
  OnboardingCapture,
  | 'stopAsking'
  | 'connectGoogle'
  | 'findAsk'
  | 'findKeywords'
  | 'findWindow'
  | 'findArea'
  | 'findExclude'
  | 'findPreferCheap'
  | 'findShortCommitment'
  | 'findPreferTransit'
  | 'findTimeOfDay'
  | 'findDay'
  | 'findMaxPrice'
  | 'findAvoidMidday'
  | 'findTooFar'
>;

export type FindReplaceTurn = {
  capture: FindReplaceCapture;
  activityOffer: boolean;
  retryStoredFind: boolean;
  findTown: string | null;
  findAges: readonly number[];
  storedFind: boolean;
};

function findRefinedThisTurn(capture: FindReplaceCapture): boolean {
  return (
    Boolean(capture.findArea?.trim()) ||
    (capture.findExclude?.length ?? 0) > 0 ||
    capture.findPreferCheap === true ||
    capture.findShortCommitment === true ||
    Boolean(acceptCatalogWindow(capture.findWindow))
  );
}

function refinedThisTurn(capture: FindReplaceCapture): boolean {
  return (
    findRefinedThisTurn(capture) ||
    capture.findPreferTransit === true ||
    Boolean(capture.findTimeOfDay) ||
    Boolean(capture.findDay) ||
    capture.findMaxPrice != null ||
    capture.findAvoidMidday === true ||
    capture.findTooFar === true
  );
}

/**
 * The first speak of a find is replaced by the second speak. The discard of
 * that first draft and `runsFind` share this function so they cannot drift.
 * `activityOffer` is known only after `withLinkedActivity`. A first-speak hold
 * asks with `activityOffer: false`; if an offer later takes the turn, that
 * draft is still not sent.
 */
export function findReplacesFirstSpeak(turn: FindReplaceTurn): boolean {
  const askedThisTurn =
    Boolean(turn.capture.findAsk?.trim()) || (turn.capture.findKeywords?.length ?? 0) > 0;
  return (
    threadOnboardingV2Enabled() &&
    turn.capture.stopAsking !== true &&
    turn.capture.connectGoogle !== true &&
    !turn.activityOffer &&
    (askedThisTurn ||
      Boolean(acceptCatalogWindow(turn.capture.findWindow)) ||
      turn.retryStoredFind ||
      (Boolean(turn.findTown) &&
        turn.findAges.length > 0 &&
        (!turn.storedFind || refinedThisTurn(turn.capture))))
  );
}

/** Empty the held draft so a later send cannot pick the first speak back up. */
export function withoutHeldProse<T extends { body: string; prose: string; bubbles: string[] }>(
  spoken: T,
): T {
  return { ...spoken, body: '', prose: '', bubbles: [] };
}
