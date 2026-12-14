import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { normalizePhoneE164 } from '~/lib/channels/phone';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { type TestDb, createTestDb } from '~/lib/testing/pglite';
import { foldIntakeBurst, rememberBurstText } from './inbound-burst';

/**
 * A preview text and the link that follows it are one turn. The fold holds
 * only while the first text has no page, and only on a preview id.
 */

const KEY = Buffer.alloc(32, 7).toString('base64');
const PHONE = '+14165550199';
const LINK = 'https://anc.ca.apm.activecommunities.com/toronto/activity/search/detail/207168';

describe('intake burst fold', () => {
  let db: TestDb;

  beforeEach(async () => {
    process.env.APP_ENCRYPTION_KEY = KEY;
    db = await createTestDb();
  });

  afterEach(async () => {
    await db.close();
  });

  it('reads a link that arrives inside the burst before the turn replies', async () => {
    const phone = normalizePhoneE164(PHONE);
    if (!phone) throw new Error('phone');
    const phoneHash = phoneBlindIndex(phone);
    const first = 'preview-inbound-text';
    const second = 'preview-inbound-link';
    await rememberBurstText(db.database, {
      from: PHONE,
      text: 'can you sign Leo up for this',
      providerId: first,
    });
    const inbound = { body: 'can you sign Leo up for this', providerId: first };
    const pending = foldIntakeBurst(db.database, inbound, phoneHash, new Date());
    await new Promise((resolve) => setTimeout(resolve, 700));
    await rememberBurstText(db.database, {
      from: PHONE,
      text: LINK,
      providerId: second,
    });
    const claimed = await pending;
    expect(claimed).toEqual([second]);
    expect(inbound.body).toContain('can you sign Leo up for this');
    expect(inbound.body).toContain(LINK);
  }, 15_000);

  it('does not hold a live text that is already the whole turn', async () => {
    const phone = normalizePhoneE164(PHONE);
    if (!phone) throw new Error('phone');
    const phoneHash = phoneBlindIndex(phone);
    await rememberBurstText(db.database, {
      from: PHONE,
      text: 'can you sign Leo up for this',
      providerId: 'linq-live-1',
    });
    const inbound = { body: 'can you sign Leo up for this', providerId: 'linq-live-1' };
    const started = performance.now();
    const claimed = await foldIntakeBurst(db.database, inbound, phoneHash, new Date());
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(claimed).toEqual([]);
    expect(inbound.body).toBe('can you sign Leo up for this');
  });
});
