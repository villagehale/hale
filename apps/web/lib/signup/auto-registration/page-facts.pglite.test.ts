import { readFileSync } from 'node:fs';
import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import { PROVIDER_CREDENTIALS_ENABLED_ENV } from '../credentials/flag';
import { PROVIDER_CREDENTIALS_MASTER_KEY_ENV } from '../credentials/kms';
import { loadCredentialsForRun } from '../credentials/store';
import { prepareAutoFill } from './fill';
import { rememberSignupFact } from './memory-store';

const KEY = Buffer.alloc(32, 4).toString('base64');
const NOW = new Date('2026-12-07T08:00:00.000Z');
const HOST = 'recdesk.example-rec.test';

function fixture(name: string): string {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
}

let db: TestDb;

beforeAll(async () => {
  vi.stubEnv('APP_ENCRYPTION_KEY', KEY);
  vi.stubEnv(PROVIDER_CREDENTIALS_ENABLED_ENV, 'true');
  vi.stubEnv(PROVIDER_CREDENTIALS_MASTER_KEY_ENV, KEY);
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
  vi.unstubAllEnvs();
});

describe('saved signup facts', () => {
  it('asks for parent gender once and does not ask after the fact is saved', async () => {
    const family = await seedFamily(db.database);
    const childId = await seedChild(db.database, family.familyId, 'Maya', 68);
    await db.database
      .update(schema.children)
      .set({ lastName: 'Child' })
      .where(eq(schema.children.id, childId));
    const base = {
      familyId: family.familyId,
      childId,
      parentUserId: family.parentUserId,
      html: fixture('milton-perfectmind-gender.html'),
      streetRequired: false,
      alreadyApproved: true,
      state: null,
      messageId: null,
      activityKey: 'tumble',
      providerHost: HOST,
      now: NOW,
    };
    const first = await prepareAutoFill(db.database, base);
    expect(first.action).toBe('ask');
    if (first.action !== 'ask') return;
    expect(first.field).toBe('parent_gender');
    expect(first.label).toBe('Parent/guardian Gender');
    await rememberSignupFact(db.database, {
      familyId: family.familyId,
      childId,
      parentUserId: family.parentUserId,
      key: 'parent_gender',
      text: 'woman',
      now: NOW,
    });
    const second = await prepareAutoFill(db.database, base);
    expect(second.action).not.toBe('ask');
  });

  it('stores a username that fits the site rule with the provider account', async () => {
    const family = await seedFamily(db.database);
    const childId = await seedChild(db.database, family.familyId, 'Maya', 68);
    await db.database
      .update(schema.children)
      .set({ lastName: 'Child' })
      .where(eq(schema.children.id, childId));
    const prepared = await prepareAutoFill(db.database, {
      familyId: family.familyId,
      childId,
      parentUserId: family.parentUserId,
      html: fixture('tulsa-recdesk-username.html'),
      streetRequired: false,
      alreadyApproved: true,
      state: null,
      messageId: null,
      activityKey: 'tumble',
      providerHost: HOST,
      now: NOW,
      random: () => Buffer.alloc(4, 0),
    });
    expect(prepared.action).toBe('go');
    const stored = await loadCredentialsForRun(db.database, {
      familyId: family.familyId,
      providerHost: HOST,
      now: NOW,
      parentUserId: family.parentUserId,
    });
    expect(stored?.username).toBe('testparent0000');
    expect(stored?.username).not.toContain('@');
    expect(stored?.username).not.toBe(`${family.familyId}@example.test`);
  });
});
