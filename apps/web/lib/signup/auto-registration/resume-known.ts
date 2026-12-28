import { type Database, schema } from '@hale/db';
import { and, eq, sql } from 'drizzle-orm';

import { grantAnsweredFields } from '../consent';
import { slotsToGrant } from './fill';
import { isKnown } from './memory';
import { loadFamilyMemory, satisfyPlanWaiver } from './memory-store';
import { parsePersistedAuto, savePersistedAuto } from './persist';

/**
 * A plan parked on a field continues on its own once that field is stored and
 * confirmed. A derived date of birth is not confirmed. Nothing is texted here:
 * the next claim fills from memory, and asks only a field Hale has never seen.
 */
export async function resumeParkedKnownFields(
  database: Database,
  input: { now: Date },
): Promise<number> {
  const offers = schema.authorizedSignupOffers;
  const rows = await database
    .select({
      id: offers.id,
      familyId: offers.familyId,
      childId: offers.childId,
      parentUserId: offers.parentUserId,
      authorizingMessageId: offers.authorizingMessageId,
      activityKey: offers.activityKey,
      providerHost: offers.providerHost,
      autoRegistration: offers.autoRegistration,
    })
    .from(offers)
    .where(
      and(
        eq(offers.status, 'planned'),
        sql`${offers.autoRegistration}->>'phase' = 'awaiting_field'`,
      ),
    );
  let resumed = 0;
  for (const row of rows) {
    const persisted = parsePersistedAuto(row.autoRegistration);
    if (!persisted || persisted.state.phase !== 'awaiting_field') continue;
    const loaded = await loadFamilyMemory(database, {
      familyId: row.familyId,
      childId: row.childId,
      parentUserId: row.parentUserId,
    });
    const memory = await satisfyPlanWaiver(
      database,
      { familyId: row.familyId, offerId: row.id, now: input.now },
      loaded,
    );
    const pending = persisted.state.pendingField;
    const page = persisted.state.pendingPageField;
    const known = pending
      ? isKnown(memory, pending)
      : Boolean(page && memory.pageAnswers?.[page.key]?.trim());
    if (!known) continue;
    if (row.authorizingMessageId) {
      // Same grant as the parent-answer path: required slots the family already
      // holds. A stored postal code or allergy note the parent did not authorize
      // stays off the grant.
      await grantAnsweredFields(database, {
        familyId: row.familyId,
        parentUserId: row.parentUserId,
        messageId: row.authorizingMessageId,
        activityKey: row.activityKey,
        providerHost: row.providerHost,
        fields: slotsToGrant(memory, persisted.required),
        now: input.now,
      });
    }
    await savePersistedAuto(database, {
      offerId: row.id,
      familyId: row.familyId,
      parentUserId: row.parentUserId,
      state: {
        ...persisted.state,
        phase: 'ready',
        pendingField: null,
        pendingPageField: null,
      },
      required: persisted.required,
      now: input.now,
      releaseClaim: true,
    });
    resumed += 1;
  }
  return resumed;
}
