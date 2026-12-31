import { type Database, schema } from '@hale/db';
import { eq } from 'drizzle-orm';

/**
 * Real signup state for the outbound claim guard. A pending offer is not a
 * started signup. `submitting` is a run underway. `completed` is a confirmation.
 */
export interface SignupSendState {
  started: boolean;
  confirmed: boolean;
}

export const NO_SIGNUP_SEND_STATE: SignupSendState = { started: false, confirmed: false };

export async function loadSignupSendState(
  database: Database,
  familyId: string,
): Promise<SignupSendState> {
  const rows = await database
    .select({ status: schema.authorizedSignupOffers.status })
    .from(schema.authorizedSignupOffers)
    .where(eq(schema.authorizedSignupOffers.familyId, familyId));
  return {
    started: rows.some((row) => row.status === 'submitting' || row.status === 'completed'),
    confirmed: rows.some((row) => row.status === 'completed'),
  };
}
