import { createHash } from 'node:crypto';
import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTestDb } from '~/lib/testing/pglite';
import { optOutReadingKey } from './opt-out-reader';
import { OPT_OUT_READING_TTL_MS, readKnownOptOut, rememberOptOut } from './opt-out-store';

const KEY = Buffer.alloc(32, 9).toString('base64');
const TEXT = 'please stop texting me about this';

describe('opt-out text readings', () => {
  const previous = process.env.APP_ENCRYPTION_KEY;
  let db: Awaited<ReturnType<typeof createTestDb>>;

  beforeAll(async () => {
    process.env.APP_ENCRYPTION_KEY = KEY;
    db = await createTestDb();
  }, 120_000);

  afterAll(async () => {
    process.env.APP_ENCRYPTION_KEY = previous;
    await db.close();
  });

  it('answers a repeated text from one primary-key read and does not store the words', async () => {
    const input = { text: TEXT, language: 'en' as const, region: 'CA' as const };
    expect(await readKnownOptOut(db.database, input)).toBeNull();

    await rememberOptOut(db.database, input, {
      intent: 'stop',
      confirmation: 'Okay, I will stop.',
      language: 'en',
    });

    const started = Date.now();
    const reading = await readKnownOptOut(db.database, input);
    expect(Date.now() - started).toBeLessThan(300);
    expect(reading).toEqual({
      intent: 'stop',
      confirmation: 'Okay, I will stop.',
      language: 'en',
    });

    const [row] = await db.database
      .select()
      .from(schema.optOutTextReadings)
      .where(eq(schema.optOutTextReadings.textHash, optOutReadingKey(input)));
    expect(row?.intent).toBe('stop');
    expect(JSON.stringify(row)).not.toContain(TEXT);
    expect(row?.confirmationEncrypted).not.toContain('Okay, I will stop.');
  });

  it('stores a reading with nothing to send as a null confirmation', async () => {
    const input = { text: 'what is on saturday', language: null, region: null };
    await rememberOptOut(db.database, input, { intent: 'none', confirmation: '', language: 'en' });
    expect(await readKnownOptOut(db.database, input)).toEqual({
      intent: 'none',
      confirmation: '',
      language: 'en',
    });
    const [row] = await db.database
      .select({ confirmationEncrypted: schema.optOutTextReadings.confirmationEncrypted })
      .from(schema.optOutTextReadings)
      .where(eq(schema.optOutTextReadings.textHash, optOutReadingKey(input)));
    expect(row?.confirmationEncrypted).toBeNull();
  });

  it('does not serve a reading older than the TTL: one old misread cannot pin a stop', async () => {
    const input = { text: 'enough already, no more', language: 'en' as const, region: null };
    await rememberOptOut(db.database, input, { intent: 'none', confirmation: '', language: 'en' });
    expect(await readKnownOptOut(db.database, input)).not.toBeNull();
    await db.database
      .update(schema.optOutTextReadings)
      .set({ readAt: new Date(Date.now() - OPT_OUT_READING_TTL_MS - 60_000) })
      .where(eq(schema.optOutTextReadings.textHash, optOutReadingKey(input)));
    expect(await readKnownOptOut(db.database, input)).toBeNull();
    await rememberOptOut(db.database, input, {
      intent: 'stop',
      confirmation: 'Okay.',
      language: 'en',
    });
    expect((await readKnownOptOut(db.database, input))?.intent).toBe('stop');
  });

  it('does not serve a row stored under the old unsalted hash, and a new write still hits', async () => {
    const input = { text: 'stop texting, old row', language: 'en' as const, region: 'CA' as const };
    const unsalted = createHash('sha256')
      .update(
        JSON.stringify([
          input.text,
          input.language,
          input.region === undefined ? 'region-unset' : input.region,
        ]),
      )
      .digest('hex');
    expect(unsalted).not.toBe(optOutReadingKey(input));
    await db.database.insert(schema.optOutTextReadings).values({
      textHash: unsalted,
      intent: 'stop',
      language: 'en',
      confirmationEncrypted: null,
      readAt: new Date(),
    });
    expect(await readKnownOptOut(db.database, input)).toBeNull();

    await rememberOptOut(db.database, input, {
      intent: 'stop',
      confirmation: 'Okay, I will stop.',
      language: 'en',
    });
    expect(await readKnownOptOut(db.database, input)).toEqual({
      intent: 'stop',
      confirmation: 'Okay, I will stop.',
      language: 'en',
    });
  });

  it('fails open when the lookup throws', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const broken = {
      select: () => {
        throw new Error('relation missing');
      },
    };
    expect(await readKnownOptOut(broken as never, { text: 'hello', language: null })).toBeNull();
  });
});
