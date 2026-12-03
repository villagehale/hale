import { createHash, randomBytes } from 'node:crypto';
import { type Database, schema } from '@hale/db';
import { and, eq, isNull } from 'drizzle-orm';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { TEXT_START_ALPHABET, textStartTokenFromBody } from './grammar';
import { type TextStartJoinOutcome, aliasTextStartPerson } from './join';

/** Same window as a join invite. A poster can sit on a fridge for a few days. */
export const TEXT_START_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function textStartTokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** Rate-limit key for a distinct id. The raw id does not land in `rate_limits`. */
export function textStartRateKey(distinctId: string): string {
  return createHash('sha256').update(`text-start:${distinctId}`).digest('hex');
}

/**
 * Ten unbiased draws from the alphabet. 256 is not a multiple of 31, so bytes
 * at the top of the range are discarded rather than folded in.
 */
export function newTextStartToken(): string {
  const limit = TEXT_START_ALPHABET.length * Math.floor(256 / TEXT_START_ALPHABET.length);
  let out = 't_';
  while (out.length < 12) {
    for (const byte of randomBytes(16)) {
      if (byte >= limit) continue;
      out += TEXT_START_ALPHABET[byte % TEXT_START_ALPHABET.length];
      if (out.length === 12) return out;
    }
  }
  return out;
}

export async function insertTextStartToken(
  database: Database,
  input: { distinctId: string; sourceCode: string | null; now: Date },
): Promise<{ token: string; expiresAt: Date } | null> {
  const token = newTextStartToken();
  const expiresAt = new Date(input.now.getTime() + TEXT_START_TTL_MS);
  try {
    await database.insert(schema.textStartTokens).values({
      tokenHash: textStartTokenHash(token),
      distinctId: input.distinctId,
      sourceCode: input.sourceCode,
      expiresAt,
    });
    return { token, expiresAt };
  } catch (err) {
    console.warn('text-start: mint failed', {
      err: err instanceof Error ? err.name : 'unknown',
    });
    return null;
  }
}

function asDate(value: unknown): Date | null {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value;
  if (typeof value === 'string') {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return null;
}

/**
 * The first hello that carried this token. A missing, expired, or already
 * resolved token returns without aliasing and without throwing: the reply has
 * already gone out, and this must not close the session.
 */
export async function rememberTextStart(
  database: Database,
  input: {
    body: string;
    sessionId: string;
    phoneE164: string;
    now: Date;
    join?: (distinctId: string, sessionId: string) => Promise<TextStartJoinOutcome>;
  },
): Promise<void> {
  const token = textStartTokenFromBody(input.body);
  if (!token) return;
  try {
    const rows = await database
      .select()
      .from(schema.textStartTokens)
      .where(eq(schema.textStartTokens.tokenHash, textStartTokenHash(token)))
      .limit(1);
    const row = rows[0];
    if (!row || row.resolvedAt) return;
    const expires = asDate(row.expiresAt);
    if (!expires || expires.getTime() <= input.now.getTime()) return;
    const claimed = await database
      .update(schema.textStartTokens)
      .set({
        resolvedAt: input.now,
        sessionId: input.sessionId,
        phoneHash: phoneBlindIndex(input.phoneE164),
      })
      .where(and(eq(schema.textStartTokens.id, row.id), isNull(schema.textStartTokens.resolvedAt)))
      .returning({ id: schema.textStartTokens.id });
    if (claimed.length === 0) return;
    const join = input.join ?? aliasTextStartPerson;
    await join(row.distinctId, input.sessionId);
  } catch (err) {
    console.warn('text-start: resolve failed', {
      err: err instanceof Error ? err.name : 'unknown',
    });
  }
}
