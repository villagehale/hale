import { type Database, schema } from '@hale/db';
import { eq } from 'drizzle-orm';

/**
 * Real signup state for the outbound claim guard. A pending offer is not a
 * started signup. `submitting` is a run underway. `completed` is a confirmation.
 * A `planned` offer whose registration is already open, and that is not waiting
 * on the parent, is a start Hale is about to make: the approved reply goes out
 * before the sweep writes `submitting` and `plan_started`.
 */
export interface SignupSendState {
  started: boolean;
  confirmed: boolean;
}

export const NO_SIGNUP_SEND_STATE: SignupSendState = { started: false, confirmed: false };

/** Phases the sweep will not claim. A start claim in these phases is still false. */
const WAITING_PHASES = new Set([
  'awaiting_field',
  'awaiting_parent_account',
  'awaiting_parent_code',
  'pending_approval',
  'awaiting_field_decision',
]);

function phaseOf(autoRegistration: unknown): string {
  if (!autoRegistration || typeof autoRegistration !== 'object') return '';
  const phase = (autoRegistration as { phase?: unknown }).phase;
  return typeof phase === 'string' ? phase : '';
}

function aboutToStart(
  row: {
    status: string;
    planOpensAt: Date | null;
    planAlreadyOpen: boolean | null;
    autoRegistration: unknown;
  },
  now: Date,
): boolean {
  if (row.status !== 'planned') return false;
  const openNow =
    row.planAlreadyOpen === true ||
    (row.planOpensAt !== null && row.planOpensAt.getTime() <= now.getTime());
  if (!openNow) return false;
  return !WAITING_PHASES.has(phaseOf(row.autoRegistration));
}

export async function loadSignupSendState(
  database: Database,
  familyId: string,
  now: Date = new Date(),
): Promise<SignupSendState> {
  const rows = await database
    .select({
      status: schema.authorizedSignupOffers.status,
      planOpensAt: schema.authorizedSignupOffers.planOpensAt,
      planAlreadyOpen: schema.authorizedSignupOffers.planAlreadyOpen,
      autoRegistration: schema.authorizedSignupOffers.autoRegistration,
    })
    .from(schema.authorizedSignupOffers)
    .where(eq(schema.authorizedSignupOffers.familyId, familyId));
  return {
    started: rows.some(
      (row) => row.status === 'submitting' || row.status === 'completed' || aboutToStart(row, now),
    ),
    confirmed: rows.some((row) => row.status === 'completed'),
  };
}
