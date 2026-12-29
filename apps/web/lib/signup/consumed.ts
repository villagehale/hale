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
  if (input.inboundChannelMessageId) {
    const [row] = await database
      .select({ signupConsumedAt: schema.channelMessages.signupConsumedAt })
      .from(schema.channelMessages)
      .where(
        and(
          eq(schema.channelMessages.id, input.inboundChannelMessageId),
          eq(schema.channelMessages.familyId, input.familyId),
        ),
      )
      .limit(1);
    if (row?.signupConsumedAt) return true;
  }
  if (!input.providerMessageId) return false;
  const [row] = await database
    .select({ id: schema.channelMessages.id })
    .from(schema.channelMessages)
    .where(
      and(
        eq(schema.channelMessages.familyId, input.familyId),
        eq(schema.channelMessages.direction, 'in'),
        eq(schema.channelMessages.providerMessageId, input.providerMessageId),
        isNotNull(schema.channelMessages.signupConsumedAt),
      ),
    )
    .limit(1);
  return row != null;
}
