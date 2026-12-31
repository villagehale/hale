import { type Database, schema } from '@hale/db';
import { eq } from 'drizzle-orm';

/**
 * Real signup state for the outbound claim guard. A pending offer is not a
 * started signup. `submitting` is a run underway. `completed` is a confirmation.
 * A `planned` offer the sweep can claim now is listed in `aboutToStartOfferIds`.
 * That list does not set `started`: only the approved-yes reply for that offer
 * may claim a start before the sweep writes `submitting` and `plan_started`.
 */
export interface SignupSendState {
  started: boolean;
  confirmed: boolean;
  /** Planned offers the sweep can claim now. Absent on a pinned test state. */
  aboutToStartOfferIds?: readonly string[];
}

export const NO_SIGNUP_SEND_STATE: SignupSendState = {
  started: false,
  confirmed: false,
  aboutToStartOfferIds: [],
};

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

function availabilityClaimable(planAvailability: unknown): boolean {
  if (planAvailability == null) return true;
  if (typeof planAvailability !== 'object') return false;
  const kind = (planAvailability as { kind?: unknown }).kind;
  return kind === 'join_waitlist' || kind === 'take_option';
}

/** Same claim the sweep makes with no lead: planned, open, claimable, not waiting. */
function aboutToStart(
  row: {
    status: string;
    planOpensAt: Date | null;
    planAvailability: unknown;
    autoRegistration: unknown;
  },
  now: Date,
  familySubmitting: boolean,
): boolean {
  if (familySubmitting) return false;
  if (row.status !== 'planned') return false;
  if (row.planOpensAt === null || row.planOpensAt.getTime() > now.getTime()) return false;
  if (!availabilityClaimable(row.planAvailability)) return false;
  return !WAITING_PHASES.has(phaseOf(row.autoRegistration));
}

export async function loadSignupSendState(
  database: Database,
  familyId: string,
  now: Date = new Date(),
): Promise<SignupSendState> {
  const rows = await database
    .select({
      id: schema.authorizedSignupOffers.id,
      status: schema.authorizedSignupOffers.status,
      planOpensAt: schema.authorizedSignupOffers.planOpensAt,
      planAvailability: schema.authorizedSignupOffers.planAvailability,
      autoRegistration: schema.authorizedSignupOffers.autoRegistration,
    })
    .from(schema.authorizedSignupOffers)
    .where(eq(schema.authorizedSignupOffers.familyId, familyId));
  const familySubmitting = rows.some((row) => row.status === 'submitting');
  return {
    started: rows.some((row) => row.status === 'submitting' || row.status === 'completed'),
    confirmed: rows.some((row) => row.status === 'completed'),
    aboutToStartOfferIds: rows
      .filter((row) => aboutToStart(row, now, familySubmitting))
      .map((row) => row.id),
  };
}
