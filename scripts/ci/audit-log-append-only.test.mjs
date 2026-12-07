import { describe, expect, it } from 'vitest';
import { auditMutationHits, isAuditMutation, isProductionPath } from './audit-log-append-only.mjs';

describe('audit_log append-only', () => {
  it('recognises an update or a delete and ignores a read', () => {
    expect(isAuditMutation('await db.delete(auditLog).where(eq(auditLog.id, id));')).toBe(true);
    expect(isAuditMutation('db.update(auditLog).set({ actor: "x" })')).toBe(true);
    expect(isAuditMutation('DELETE FROM audit_log')).toBe(true);
    expect(isAuditMutation('UPDATE "audit_log" SET actor = \'x\'')).toBe(true);
    expect(isAuditMutation('await db.insert(auditLog).values(row)')).toBe(false);
    expect(isAuditMutation('audit_log is immutable')).toBe(false);
  });

  it('leaves test cleanup alone', () => {
    expect(isProductionPath('apps/web/lib/channel/spots/sweep.test.ts')).toBe(false);
    expect(isProductionPath('apps/web/lib/channel/spots/sweep.ts')).toBe(true);
    expect(isProductionPath('scripts/ci/audit-log-append-only.mjs')).toBe(false);
  });

  it('finds no production update or delete', () => {
    const hits = auditMutationHits();
    expect(hits, hits.join('\n')).toEqual([]);
  });
});
