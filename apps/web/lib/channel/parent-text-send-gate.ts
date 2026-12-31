import { AsyncLocalStorage } from 'node:async_hooks';
import type { Database } from '@hale/db';
import { speak } from '~/lib/channel/spoken-line';
import { GOOGLE_AUTH_ENDPOINT } from '~/lib/integrations/google-oauth';
import { type SignupClaimReading, readSignupClaim } from './signup-claim-read';
import {
  NO_SIGNUP_SEND_STATE,
  type SignupSendState,
  loadSignupSendState,
} from './signup-send-state';

/**
 * The send gate. Every parent text passes through the outbound seam
 * (sendLinqParts, editLinqMessage, and createLinqChat in linq/transport.ts)
 * before any provider fetch.
 *
 * (a) Signup claims. A text may say a signup was made or started only when real
 *     signup state backs that claim: a run id on the signup handler's send, a
 *     submitting offer, or a completed offer. The approved-yes reply may also
 *     claim a start for the one planned offer the sweep can submit now. A
 *     notice, or any other send, does not get that window. The model reads
 *     whether the text is that claim. An offer or a question is not a claim.
 *     Code does not match words. When the gate must intervene, the model writes
 *     one correction for the turn. A later blocked bubble in the same turn is
 *     not sent.
 * (b) Google connect links: the raw Google consent URL never goes to a parent
 *     by text. Hale's own minted /connect?...&to=google link does: onboarding
 *     sends that one link (VIL-721).
 */

export type SignupSendMark =
  | { kind: 'signup_progress'; runId: string | null }
  | { kind: 'signup_ask' }
  | { kind: 'signup_approved_start'; offerId: string };

const marks = new AsyncLocalStorage<SignupSendMark>();

export interface ParentTextTurn {
  familyId: string | null;
  correctionSent: boolean;
  state?: SignupSendState;
  readings?: Map<string, SignupClaimReading | null>;
}

const turns = new AsyncLocalStorage<ParentTextTurn>();
const injectedState = new AsyncLocalStorage<SignupSendState>();

/** A later false claim in a turn that already sent its one correction. */
export class ParentTextUnsent extends Error {
  constructor() {
    super('parent text unsent: false signup claim');
    this.name = 'ParentTextUnsent';
  }
}

export function isParentTextUnsent(err: unknown): boolean {
  return err instanceof ParentTextUnsent;
}

/** Run the send as the signup handler's own progress message for this run id. */
export function withSignupRunSend<T>(runId: string | null, send: () => Promise<T>): Promise<T> {
  return marks.run({ kind: 'signup_progress', runId: runId?.trim() ? runId.trim() : null }, send);
}

/** Run the send for an intake reply whose model output flagged a signup ask and no offer went out. */
export function withSignupAskSend<T>(send: () => Promise<T>): Promise<T> {
  return marks.run({ kind: 'signup_ask' }, send);
}

/**
 * The approved-yes reply for this offer. The gate lets a start claim through
 * only when that offer is one the sweep can submit now.
 */
export function withApprovedSignupStartSend<T>(
  offerId: string,
  send: () => Promise<T>,
): Promise<T> {
  const id = offerId.trim();
  if (!id) return send();
  return marks.run({ kind: 'signup_approved_start', offerId: id }, send);
}

/** One inbound turn. Later blocked bubbles reuse the correction already sent. */
export function withParentTextTurn<T>(turn: ParentTextTurn, send: () => Promise<T>): Promise<T> {
  return turns.run(turn, send);
}

export function newParentTextTurn(familyId: string | null): ParentTextTurn {
  return { familyId, correctionSent: false, readings: new Map() };
}

export function currentParentTextTurn(): ParentTextTurn | undefined {
  return turns.getStore();
}

/** Load this family's signup rows once for the turn. A failed read backs no claim. */
export async function ensureParentTextTurnState(database: Database): Promise<void> {
  const turn = turns.getStore();
  if (!turn || turn.state || !turn.familyId) return;
  try {
    turn.state = await loadSignupSendState(database, turn.familyId);
  } catch (err) {
    console.error(
      {
        event: 'signup_state_unread',
        err: err instanceof Error ? err.constructor.name : 'unknown',
      },
      'send gate: signup state unread',
    );
    turn.state = NO_SIGNUP_SEND_STATE;
  }
}

/** One family turn: later bubbles share the correction and the signup rows. */
export async function withFamilyParentTextTurn<T>(
  database: Database,
  familyId: string | null,
  send: () => Promise<T>,
): Promise<T> {
  if (turns.getStore()) {
    await ensureParentTextTurnState(database);
    return send();
  }
  const turn = newParentTextTurn(familyId);
  return withParentTextTurn(turn, async () => {
    await ensureParentTextTurnState(database);
    return send();
  });
}

/** Tests pin signup state without a database. */
export function withSignupSendState<T>(state: SignupSendState, send: () => Promise<T>): Promise<T> {
  return injectedState.run(state, send);
}

export type ParentTextBlock = 'google_connect' | 'signup_progress' | 'signup_ask';

/** Sent instead of a raw Google consent URL. Hale's own connect link is not replaced. */
export const GOOGLE_CONNECT_FALLBACK =
  "I can't send the Google connect link by text. You can connect Gmail and calendar later from your Hale account.";

function runBacked(): boolean {
  const mark = marks.getStore();
  return mark?.kind === 'signup_progress' && Boolean(mark.runId);
}

function approvedStartOfferId(): string | null {
  const mark = marks.getStore();
  return mark?.kind === 'signup_approved_start' ? mark.offerId : null;
}

function approvedStartBacked(state: SignupSendState): boolean {
  const offerId = approvedStartOfferId();
  if (!offerId) return false;
  return (state.aboutToStartOfferIds ?? []).includes(offerId);
}

async function signupState(): Promise<SignupSendState> {
  const pinned = injectedState.getStore();
  if (pinned) return pinned;
  const turn = turns.getStore();
  if (turn?.state) return turn.state;
  if (runBacked()) return { started: true, confirmed: false };
  return NO_SIGNUP_SEND_STATE;
}

async function claimReading(body: string): Promise<SignupClaimReading | null> {
  const turn = turns.getStore();
  const cached = turn?.readings?.get(body);
  if (cached !== undefined) return cached;
  const reading = await readSignupClaim(body);
  turn?.readings?.set(body, reading);
  return reading;
}

async function writeCorrection(state: SignupSendState): Promise<string | null> {
  return speak({
    purpose: 'signup_claim_correction',
    language: null,
    addendum: 'signup-claim-correction',
    facts: {
      started: state.started ? 'true' : 'false',
      confirmed: state.confirmed ? 'true' : 'false',
    },
  });
}

/**
 * The text to send, or null when this bubble must not go (a later false claim
 * in a turn that already sent its one correction, or a correction the model
 * could not write).
 */
export async function gateParentText(body: string): Promise<string | null> {
  if (body.includes(GOOGLE_AUTH_ENDPOINT)) {
    console.warn(
      { block: 'google_connect' },
      'send gate: parent text replaced by the safe fallback',
    );
    return GOOGLE_CONNECT_FALLBACK;
  }

  // The signup handler's own send, after a run id exists, is the backed progress text.
  if (runBacked()) return body;

  const mark = marks.getStore();
  const progressUnbacked = mark?.kind === 'signup_progress' && !mark.runId;
  const reading = progressUnbacked ? { made: false, started: true } : await claimReading(body);
  if (!reading) return body;
  if (!reading.made && !reading.started) return body;

  const state = await signupState();
  const madeOk = !reading.made || state.confirmed;
  const startedOk =
    !reading.started || state.started || state.confirmed || approvedStartBacked(state);
  if (madeOk && startedOk) return body;

  const turn = turns.getStore();
  if (turn?.correctionSent) {
    console.warn({ block: 'signup_progress' }, 'send gate: later false signup claim not sent');
    return null;
  }

  const correction = await writeCorrection(state);
  if (!correction) {
    console.error(
      { event: 'signup_claim_unwritten' },
      'send gate: the model wrote no correction for a false signup claim',
    );
    if (turn) turn.correctionSent = true;
    return null;
  }
  if (turn) {
    turn.correctionSent = true;
    turn.state = state;
  }
  console.warn({ block: 'signup_progress' }, 'send gate: false signup claim replaced');
  return correction;
}

/** Sync structural marks only. Wording is not read here. */
export function parentTextBlock(body: string): ParentTextBlock | null {
  if (body.includes(GOOGLE_AUTH_ENDPOINT)) return 'google_connect';
  const mark = marks.getStore();
  if (!mark) return null;
  if (mark.kind === 'signup_progress' && !mark.runId) return 'signup_progress';
  return null;
}
