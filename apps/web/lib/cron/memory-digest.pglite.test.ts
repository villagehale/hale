import { schema } from '@hale/db';
import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import { runMemoryDigestCron } from './memory-digest';

/**
 * Who the nightly digest writes for, through the cron's own entry point and the real
 * flag read. The digest rows are the proof: a family on gets a day and a week row, a
 * family off gets none and keeps its `applied: false` audit rows.
 */

const NOW = new Date('2026-11-30T06:48:00.000Z');
const LATER = new Date('2026-12-01T06:48:00.000Z');

let db: TestDb;
let first: string;
let second: string;

beforeAll(async () => {
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
});

beforeEach(async () => {
  vi.stubEnv('POSTHOG_FLAGS_ENABLED', 'false');
  await db.exec('truncate table families cascade');
  first = (await seedFamily(db.database, 'First')).familyId;
  second = (await seedFamily(db.database, 'Second')).familyId;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

async function written(familyId: string): Promise<number> {
  const rows = await db.database
    .select({ id: schema.familyMemoryDigests.id })
    .from(schema.familyMemoryDigests)
    .where(eq(schema.familyMemoryDigests.familyId, familyId));
  return rows.length;
}

async function auditedApplied(familyId: string): Promise<unknown[]> {
  const rows = await db.database
    .select({ after: schema.auditLog.after })
    .from(schema.auditLog)
    .where(
      and(
        eq(schema.auditLog.familyId, familyId),
        eq(schema.auditLog.actionTaken, 'memory_digest_planned'),
      ),
    );
  return rows.map((row) => (row.after as { applied: unknown }).applied);
}

function arm(apply: string | undefined, allowlist: string | undefined): void {
  vi.stubEnv('MEMORY_DIGEST_APPLY', apply);
  vi.stubEnv('MEMORY_DIGEST_FAMILY_ALLOWLIST', allowlist);
}

describe('memory digest: all-families mode', () => {
  it('writes for every family, one that signed up after the value was set included', async () => {
    arm('true', 'all-families');
    const run = await runMemoryDigestCron(db.database, NOW);
    expect(run).toMatchObject({ apply: true, families: 2, failures: 0 });
    expect([await written(first), await written(second)]).toEqual([2, 2]);
    expect(await auditedApplied(first)).toEqual([true, true]);

    const newcomer = (await seedFamily(db.database, 'Newcomer')).familyId;
    await runMemoryDigestCron(db.database, LATER);
    expect(await written(newcomer)).toBe(2);
  });

  it.each([undefined, 'false', 'True', 'true\n'])(
    'writes for nobody while MEMORY_DIGEST_APPLY is %j',
    async (apply) => {
      arm(apply, 'all-families');
      const run = await runMemoryDigestCron(db.database, NOW);
      expect(run).toMatchObject({ apply: false, families: 2, failures: 0 });
      expect([await written(first), await written(second)]).toEqual([0, 0]);
      expect(await auditedApplied(first)).toEqual([false, false]);
    },
  );
});

describe('memory digest: what the cron answer says', () => {
  it.each([
    ['all-families', true, 0],
    ['all-families\n', false, 1],
    ['All-Families', false, 1],
    ['', false, 0],
  ])('%j reports allFamilies %s and %i listed', async (allowlist, allFamilies, size) => {
    arm('true', allowlist);
    const run = await runMemoryDigestCron(db.database, NOW);
    expect(run).toMatchObject({ allFamilies, allowlistSize: size });
  });
});

describe('memory digest: every other value', () => {
  it.each([
    ['unset', undefined, 0],
    ['empty', '', 0],
    ['spaces', '   ', 0],
    ['a newline', '\n', 0],
    ['separators only', ' , ,', 0],
    ['a wrong case', 'All-Families', 1],
    ['upper case', 'ALL-FAMILIES', 1],
    ['a trailing newline', 'all-families\n', 1],
    ['a CRLF ending', 'all-families\r\n', 1],
    ['a leading space', ' all-families', 1],
    ['a trailing space', 'all-families ', 1],
    ['a trailing comma', 'all-families,', 1],
    ['the word quoted', '"all-families"', 1],
    ['the word twice', 'all-families,all-families', 1],
    ['a near word', 'all', 1],
    ['an underscore', 'all_families', 1],
    ['a star', '*', 1],
    ['a boolean', 'true', 1],
    ['the CI sentinel', 'forced-on', 1],
  ])('%s writes for nobody', async (_label, allowlist, size) => {
    arm('true', allowlist);
    const run = await runMemoryDigestCron(db.database, NOW);
    expect(run).toMatchObject({
      apply: size > 0,
      allowlistSize: size,
      families: 2,
      failures: 0,
    });
    expect([await written(first), await written(second)]).toEqual([0, 0]);
    expect(await auditedApplied(first)).toEqual([false, false]);
  });

  it.each([
    ['one id', (id: string) => id, 1],
    ['an id with spaces and a newline', (id: string) => ` ${id} \n`, 1],
    ['the word before an id', (id: string) => `all-families,${id}`, 2],
    ['the word after an id', (id: string) => `${id}, all-families`, 2],
    ['a star beside an id', (id: string) => `*,${id}`, 2],
  ])('%s writes for the listed family only', async (_label, list, size) => {
    arm('true', list(first));
    const run = await runMemoryDigestCron(db.database, NOW);
    expect(run).toMatchObject({ apply: true, allowlistSize: size });
    expect([await written(first), await written(second)]).toEqual([2, 0]);
    expect(await auditedApplied(second)).toEqual([false, false]);
  });

  it('a list naming both families writes for both', async () => {
    arm('true', `${first} , ${second}`);
    await runMemoryDigestCron(db.database, NOW);
    expect([await written(first), await written(second)]).toEqual([2, 2]);
  });
});
