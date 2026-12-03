import { schema } from '@hale/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import { claimFoundingSlot } from './founding-slot.js';

let db: TestDb;

beforeAll(async () => {
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
});

beforeEach(async () => {
  await db.exec('TRUNCATE families CASCADE');
});

async function fillSlots(n: number): Promise<void> {
  await db.exec(
    `INSERT INTO families (display_name, founding_number)
     SELECT 'slot', g FROM generate_series(1, ${n}) AS g`,
  );
}

describe('claimFoundingSlot', () => {
  it('assigns 1, then 2, and returns the same number on a second claim', async () => {
    const first = await seedFamily(db.database, 'First');
    const second = await seedFamily(db.database, 'Second');

    expect(await claimFoundingSlot(db.database, first.familyId)).toEqual({
      status: 'founding',
      foundingNumber: 1,
    });
    expect(await claimFoundingSlot(db.database, second.familyId)).toEqual({
      status: 'founding',
      foundingNumber: 2,
    });
    expect(await claimFoundingSlot(db.database, first.familyId)).toEqual({
      status: 'founding',
      foundingNumber: 1,
    });
  });

  it('does not store 101 when 100 numbers are already taken', async () => {
    await fillSlots(100);
    const late = await seedFamily(db.database, 'Late');

    expect(await claimFoundingSlot(db.database, late.familyId)).toEqual({
      status: 'list',
      foundingNumber: null,
    });
    const [row] = await db.database
      .select({ foundingNumber: schema.families.foundingNumber })
      .from(schema.families)
      .where(eq(schema.families.id, late.familyId));
    expect(row?.foundingNumber).toBeNull();
    const [highest] = await db.database
      .select({ max: sql<number>`max(${schema.families.foundingNumber})` })
      .from(schema.families);
    expect(Number(highest?.max)).toBe(100);
  });

  it('keeps a number the family already holds', async () => {
    const { familyId } = await seedFamily(db.database, 'Held');
    await db.database
      .update(schema.families)
      .set({ foundingNumber: 7 })
      .where(eq(schema.families.id, familyId));

    expect(await claimFoundingSlot(db.database, familyId)).toEqual({
      status: 'founding',
      foundingNumber: 7,
    });
  });
});
