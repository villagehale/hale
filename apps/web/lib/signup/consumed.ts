import { type Database, schema } from '@hale/db';
import { and, eq, isNotNull } from 'drizzle-orm';

/** Record that signup already took this inbound, so a replay is not a new answer. */
export async function markInboundSignupConsumed(
  database: Database,
  input: { familyId: string; inboundChannelMessageId: string; now: Date },
): Promise<void> {
  await database
    .update(schema.channelMessages)
    .set({ signupConsumedAt: input.now })
    .where(
      and(
        eq(schema.channelMessages.id, input.inboundChannelMessageId),
        eq(schema.channelMessages.familyId, input.familyId),
        eq(schema.channelMessages.direction, 'in'),
      ),
    );
}

export async function inboundSignupConsumed(
  database: Database,
  input: {
    familyId: string;
    inboundChannelMessageId?: string | null;
    providerMessageId?: string | null;
  },
): Promise<boolean> {
  // The intake fake returns every ledger row and ignores the where clause.
  // Match the row here so an ordinary onboarding text is not treated as consumed.
  if (input.inboundChannelMessageId) {
    const rows = await database
      .select({
        id: schema.channelMessages.id,
        familyId: schema.channelMessages.familyId,
        signupConsumedAt: schema.channelMessages.signupConsumedAt,
      })
      .from(schema.channelMessages)
      .where(
        and(
          eq(schema.channelMessages.id, input.inboundChannelMessageId),
          eq(schema.channelMessages.familyId, input.familyId),
        ),
      );
    if (
      rows.some(
        (row) =>
          row.id === input.inboundChannelMessageId &&
          row.familyId === input.familyId &&
          row.signupConsumedAt != null,
      )
    ) {
      return true;
    }
  }
  if (!input.providerMessageId) return false;
  const rows = await database
    .select({
      familyId: schema.channelMessages.familyId,
      direction: schema.channelMessages.direction,
      providerMessageId: schema.channelMessages.providerMessageId,
      signupConsumedAt: schema.channelMessages.signupConsumedAt,
    })
    .from(schema.channelMessages)
    .where(
      and(
        eq(schema.channelMessages.familyId, input.familyId),
        eq(schema.channelMessages.direction, 'in'),
        eq(schema.channelMessages.providerMessageId, input.providerMessageId),
        isNotNull(schema.channelMessages.signupConsumedAt),
      ),
    );
  return rows.some(
    (row) =>
      row.familyId === input.familyId &&
      row.direction === 'in' &&
      row.providerMessageId === input.providerMessageId &&
      row.signupConsumedAt != null,
  );
}
