import { describe, expect, it } from 'vitest';
import {
  GRANDFATHERED_DESTRUCTIVE_MIGRATIONS,
  isDestructiveMigration,
  newDestructiveMigrations,
  stripSqlComments,
} from './additive-migrations.mjs';

describe('additive migrations', () => {
  it('ignores rollback notes and still sees a real drop', () => {
    const commented = '-- ALTER TABLE "audit_log" DROP COLUMN IF EXISTS "audience";\n';
    expect(stripSqlComments(commented).includes('DROP')).toBe(false);
    expect(isDestructiveMigration(commented)).toBe(false);
    expect(isDestructiveMigration('DROP INDEX IF EXISTS "old_idx";\n')).toBe(false);
    expect(isDestructiveMigration('ALTER TABLE "t" ALTER COLUMN "c" DROP NOT NULL;\n')).toBe(false);
    expect(isDestructiveMigration('DROP TABLE IF EXISTS "child_documents";\n')).toBe(true);
    expect(isDestructiveMigration('ALTER TABLE "t" DROP COLUMN IF EXISTS "notes";\n')).toBe(true);
    expect(isDestructiveMigration('TRUNCATE "audit_log";\n')).toBe(true);
    expect(isDestructiveMigration('DELETE FROM "families" WHERE false;\n')).toBe(true);
  });

  it('allows only the migrations that already dropped something', () => {
    expect(newDestructiveMigrations()).toEqual([]);
    expect(GRANDFATHERED_DESTRUCTIVE_MIGRATIONS).toContain('0102_legacy_table_drops.sql');
  });
});
