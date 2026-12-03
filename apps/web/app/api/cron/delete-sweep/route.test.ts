import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeletionSweepSummary } from '~/lib/rights/delete';
import { emptyOrphanSweepSummary } from '~/lib/rights/orphan-users';

/**
 * The delete-sweep cron answers with counts and outcome codes only (rule #1): the sweep
 * summary names each Google row by integration id, and the response must not. The sweeps
 * themselves are pinned against pglite in rights/; here they are stubbed at the module
 * boundary so the route's own response shaping is what is tested.
 */

const SECRET = 'cron-secret-delete-sweep';
const INTEGRATION_ID = '7d0a4c1e-3b52-4f8e-9a61-2c5d8e0f1b37';
const runDeletionSweepMock = vi.fn();
const sweepRecordRetentionMock = vi.fn();
const sweepExpiredProviderSessionsMock = vi.fn();
const pageOpsMock = vi.fn();
const dropStrandedWhileOffMock = vi.fn();

vi.mock('~/lib/db', () => ({ db: () => ({}) }));
vi.mock('~/lib/cron/heartbeat', () => ({ stampCronHeartbeat: vi.fn() }));
vi.mock('~/lib/rights/delete', async (importOriginal) => ({
  ...(await importOriginal<typeof import('~/lib/rights/delete')>()),
  runDeletionSweep: (...args: unknown[]) => runDeletionSweepMock(...args),
  sweepMessageRetention: async () => ({ messages: 0 }),
}));
vi.mock('~/lib/rights/orphan-users', async (importOriginal) => ({
  ...(await importOriginal<typeof import('~/lib/rights/orphan-users')>()),
  dropStrandedWhileOff: (...args: unknown[]) => dropStrandedWhileOffMock(...args),
}));
vi.mock('~/lib/rights/record-retention', () => ({
  sweepRecordRetention: (...args: unknown[]) => sweepRecordRetentionMock(...args),
}));
vi.mock('~/lib/monitoring/failure-page', () => ({
  pageOps: (...args: unknown[]) => pageOpsMock(...args),
}));
vi.mock('~/lib/channel/checkin/notes', () => ({ purgeExpiredCheckInNotes: async () => 0 }));
vi.mock('~/lib/channel/linq/roster-retention', () => ({
  sweepRosterRetention: async () => ({ outcome: 'not_migrated' }),
}));
vi.mock('~/lib/channel/linq/secret-santa', () => ({
  sweepSecretSantaRetention: async () => ({ cancelled: 0, deleted: 0 }),
}));
vi.mock('~/lib/signup/browser-use/runner', () => ({ remoteProfileDeleterFromEnv: () => null }));
vi.mock('~/lib/signup/browser-use/vault', async (importOriginal) => ({
  ...(await importOriginal<typeof import('~/lib/signup/browser-use/vault')>()),
  sweepExpiredProviderSessions: (...args: unknown[]) => sweepExpiredProviderSessionsMock(...args),
}));
vi.mock('~/lib/signup/credentials/store', () => ({
  sweepStaleProviderCredentials: async () => ({ deleted: 0 }),
}));

function summaryWithGoogleRow(): DeletionSweepSummary {
  return {
    erased: 1,
    orphans: emptyOrphanSweepSummary(),
    purgedObjects: 0,
    googleRevokePending: 0,
    googleEndFailed: 0,
    pastGoogleWait: { unconfirmed: 0, endFailed: 0, page: 'nothing_to_page' },
    google: [{ integrationId: INTEGRATION_ID, provider: 'gcal', google: 'revoked' }],
    undecodableIntake: { sessions: 0, page: 'nothing_to_page' },
    erasureBilling: {
      cancelled: 0,
      notEnded: 0,
      erasedNotEnded: 0,
      unboundLeft: 0,
      page: 'nothing_to_page',
    },
    portalLogins: { unanswered: 0, notConfigured: 0, page: 'nothing_to_page' },
  };
}

describe('GET /api/cron/delete-sweep — counts only', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('CRON_SECRET', SECRET);
    vi.spyOn(console, 'info').mockImplementation(() => {});
    runDeletionSweepMock.mockReset().mockResolvedValue(summaryWithGoogleRow());
    sweepRecordRetentionMock.mockReset().mockResolvedValue({
      removedEpisodesBlanked: 0,
      proactiveCandidatesDeleted: 0,
      billingNoticesStripped: 0,
      emailHandlesDeleted: 0,
    });
    dropStrandedWhileOffMock.mockReset().mockResolvedValue(0);
    sweepExpiredProviderSessionsMock
      .mockReset()
      .mockResolvedValue({ deleted: 0, remotePending: 0, remoteFailed: 0 });
    pageOpsMock.mockReset().mockResolvedValue('paged');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('answers with the Google counts line, never an integration id', async () => {
    const { GET } = await import('./route');

    const res = await GET(
      new Request('http://localhost/api/cron/delete-sweep', {
        headers: { authorization: `Bearer ${SECRET}` },
      }),
    );

    expect(res.status).toBe(200);
    // Positive control: the summary the route was handed does name the row.
    expect(JSON.stringify(await runDeletionSweepMock.mock.results[0]?.value)).toContain(
      INTEGRATION_ID,
    );
    const body = await res.json();
    expect(JSON.stringify(body)).not.toContain(INTEGRATION_ID);
    expect(body).toMatchObject({
      ok: true,
      erased: 1,
      purgedObjects: 0,
      google: {
        googleRevokePending: 0,
        googleEndFailed: 0,
        pastGoogleWait: { unconfirmed: 0, endFailed: 0, page: 'nothing_to_page' },
        google: { revoked: 1 },
      },
    });
  });

  it('pages and moves on when one step throws: the 48-hour provider-session delete still runs', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    sweepRecordRetentionMock.mockRejectedValue(new Error('statement timeout'));
    sweepExpiredProviderSessionsMock.mockResolvedValue({
      deleted: 2,
      remotePending: 0,
      remoteFailed: 0,
    });
    const { GET } = await import('./route');

    const res = await GET(
      new Request('http://localhost/api/cron/delete-sweep', {
        headers: { authorization: `Bearer ${SECRET}` },
      }),
    );

    expect(sweepExpiredProviderSessionsMock).toHaveBeenCalledTimes(1);
    expect(pageOpsMock).toHaveBeenCalledTimes(1);
    expect(pageOpsMock.mock.calls[0]?.[1]).toEqual({
      site: 'retention_step_failed',
      facts: { step: 'record_retention' },
    });
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body).toMatchObject({
      ok: false,
      recordRetention: { failed: true, page: 'paged' },
      providerSessions: { deleted: 2 },
    });
    // The error's own words never leave: they can echo a row.
    expect(JSON.stringify(body)).not.toContain('statement timeout');
  });

  it('pages and fails the hour when one person of the orphan sweep failed, and the steps after it run', async () => {
    runDeletionSweepMock.mockResolvedValue({
      ...summaryWithGoogleRow(),
      orphans: { ...emptyOrphanSweepSummary(), swept: 2, failed: 1 },
    });
    const { GET } = await import('./route');

    const res = await GET(
      new Request('http://localhost/api/cron/delete-sweep', {
        headers: { authorization: `Bearer ${SECRET}` },
      }),
    );

    expect(pageOpsMock.mock.calls.map((call) => call[1])).toEqual([
      { site: 'retention_step_failed', facts: { step: 'orphan_sweep' } },
    ]);
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({
      ok: false,
      erased: 1,
      orphans: { swept: 2, failed: 1 },
      orphanSweep: { failed: true, page: 'paged' },
    });
    expect(sweepExpiredProviderSessionsMock).toHaveBeenCalledTimes(1);
  });

  it('drops the rows of stranded people past their window even when the deletion sweep throws', async () => {
    runDeletionSweepMock.mockRejectedValue(new Error('a file could not be removed'));
    dropStrandedWhileOffMock.mockResolvedValue(2);
    const { GET } = await import('./route');

    const res = await GET(
      new Request('http://localhost/api/cron/delete-sweep', {
        headers: { authorization: `Bearer ${SECRET}` },
      }),
    );

    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({
      deletionSweep: { failed: true, page: 'paged' },
      strandedDropped: 2,
    });
    expect(console.info).toHaveBeenCalledWith(
      { strandedDropped: 2 },
      'cron/delete-sweep: dropped records of stranded people while the account sweep is off',
    );
  });

  it('pages nothing when every step runs', async () => {
    const { GET } = await import('./route');

    const res = await GET(
      new Request('http://localhost/api/cron/delete-sweep', {
        headers: { authorization: `Bearer ${SECRET}` },
      }),
    );

    expect(res.status).toBe(200);
    expect(pageOpsMock).not.toHaveBeenCalled();
    expect(sweepExpiredProviderSessionsMock).toHaveBeenCalledTimes(1);
  });
});
