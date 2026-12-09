import { type Database, schema } from '@hale/db';
import { and, eq, gt } from 'drizzle-orm';
import { decryptString, encryptString } from '~/lib/crypto/string-cipher';
import {
  type OptOutReadInput,
  type OptOutReading,
  optOutReadingFromCache,
  optOutReadingKey,
} from './opt-out-reader';

/**
 * A stored reading is served for this long after it was written. One model misread
 * of a short text (a stop read as nothing) would otherwise be pinned for every
 * parent who sends the same words, and a parent who texts STOP again would get the
 * same answer back. The in-memory read cache holds for 60s for the same reason.
 * An hour covers the gate's repeated canary and bounds the damage of one bad read.
 */
export const OPT_OUT_READING_TTL_MS = 60 * 60 * 1000;

/**
 * The hot path for a text we have already read. One primary-key lookup. The words
 * are not in the row. A miss, or any failure of the table, falls through to the
 * model: a deploy that has not applied the migration yet still answers.
 */
export async function readKnownOptOut(
  database: Database,
  input: Pick<OptOutReadInput, 'text' | 'language' | 'region' | 'openAsk'>,
): Promise<OptOutReading | null> {
  try {
    const [row] = await database
      .select({
        intent: schema.optOutTextReadings.intent,
        language: schema.optOutTextReadings.language,
        situation: schema.optOutTextReadings.situation,
        who: schema.optOutTextReadings.who,
        confirmationEncrypted: schema.optOutTextReadings.confirmationEncrypted,
      })
      .from(schema.optOutTextReadings)
      .where(
        and(
          eq(schema.optOutTextReadings.textHash, optOutReadingKey(input)),
          gt(schema.optOutTextReadings.readAt, new Date(Date.now() - OPT_OUT_READING_TTL_MS)),
        ),
      )
      .limit(1);
    if (!row) return null;
    const confirmation = row.confirmationEncrypted ? decryptString(row.confirmationEncrypted) : '';
    return optOutReadingFromCache({
      intent: row.intent,
      language: row.language,
      situation: row.situation,
      who: row.who,
      confirmation,
    });
  } catch (err) {
    console.error(
      { err: err instanceof Error ? err.name : 'unknown' },
      'opt-out store: read failed - asking the model',
    );
    return null;
  }
}

/** Remember a reading that succeeded. A late read is not remembered: its confirmation
 * may mention when the text arrived, which the next text did not. */
export async function rememberOptOut(
  database: Database,
  input: Pick<OptOutReadInput, 'text' | 'language' | 'region' | 'openAsk'>,
  reading: OptOutReading,
): Promise<void> {
  try {
    const confirmationEncrypted = reading.confirmation ? encryptString(reading.confirmation) : null;
    const values = {
      textHash: optOutReadingKey(input),
      intent: reading.intent,
      language: reading.language ?? null,
      situation: reading.situation ?? null,
      who: reading.who ?? null,
      confirmationEncrypted,
    };
    await database
      .insert(schema.optOutTextReadings)
      .values(values)
      .onConflictDoUpdate({
        target: schema.optOutTextReadings.textHash,
        set: {
          intent: values.intent,
          language: values.language,
          situation: values.situation,
          who: values.who,
          confirmationEncrypted: values.confirmationEncrypted,
          readAt: new Date(),
        },
      });
  } catch (err) {
    console.error(
      { err: err instanceof Error ? err.name : 'unknown' },
      'opt-out store: write failed - the reading still stands',
    );
  }
}
