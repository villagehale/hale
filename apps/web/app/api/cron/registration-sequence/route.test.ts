import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The registration ladder's lane switch lives in this route (VIL-226): unless
 * REGISTRATION_LADDER_ENABLED is exactly `true` the unsolicited ladder does not
 * run. A parent who asked to be reminded still does (VIL-917). The group-decision
 * flush sends group bubbles, so the same lane holds it.
 */

const runRegistrationSequenceCronMock = vi.fn();
const flushGroupDecisionSyncsMock = vi.fn();

vi.mock('~/lib/registration/sequence/run', () => ({
  runRegistrationSequenceCron: (...args: unknown[]) => runRegistrationSequenceCronMock(...args),
}));
vi.mock('~/lib/channel/linq/family-outbound', () => ({
  flushGroupDecisionSyncs: (...args: unknown[]) => flushGroupDecisionSyncsMock(...args),
}));
vi.mock('~/lib/telemetry/langfuse', () => ({ flushTelemetry: async () => {} }));
vi.mock('~/lib/cron/heartbeat', () => ({ stampCronHeartbeat: vi.fn() }));
vi.mock('~/lib/db', () => ({ db: () => ({}) }));

const SECRET = 'test-cron-secret';

function request(): Request {
  return new Request('https://app.example.com/api/cron/registration-sequence', {
    headers: { authorization: `Bearer ${SECRET}` },
  });
}

describe('GET /api/cron/registration-sequence — the registration_ladder lane', () => {
  beforeEach(() => {
    vi.stubEnv('CRON_SECRET', SECRET);
    runRegistrationSequenceCronMock.mockReset().mockResolvedValue({ evaluated: 0, sent: 0 });
    flushGroupDecisionSyncsMock.mockReset().mockResolvedValue({ flushed: 0 });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('runs only parent-asked reminders while REGISTRATION_LADDER_ENABLED is unset', async () => {
    vi.stubEnv('REGISTRATION_LADDER_ENABLED', undefined);
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const { GET } = await import('./route');

    const response = await GET(request());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      evaluated: 0,
      sent: 0,
      lane: 'registration_ladder',
      outcome: 'parent_asked_only',
      groupSync: 'lane_off',
    });
    expect(runRegistrationSequenceCronMock).toHaveBeenCalledTimes(1);
    expect(runRegistrationSequenceCronMock.mock.calls[0]?.[3]).toEqual({ parentAskedOnly: true });
    expect(flushGroupDecisionSyncsMock).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith(
      {
        lane: 'registration_ladder',
        env: 'REGISTRATION_LADDER_ENABLED',
        outcome: 'parent_asked_only',
        evaluated: 0,
        sent: 0,
      },
      'registration ladder: lane off, parent-asked reminders only',
    );
  });

  it('fails closed on a value that only prints as true, and still runs parent-asked reminders', async () => {
    vi.stubEnv('REGISTRATION_LADDER_ENABLED', 'true\n');
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const { GET } = await import('./route');

    await GET(request());

    expect(runRegistrationSequenceCronMock).toHaveBeenCalledTimes(1);
    expect(runRegistrationSequenceCronMock.mock.calls[0]?.[3]).toEqual({ parentAskedOnly: true });
  });

  it('runs the ladder once when the lane is exactly true', async () => {
    vi.stubEnv('REGISTRATION_LADDER_ENABLED', 'true');
    const { GET } = await import('./route');

    const response = await GET(request());

    expect(runRegistrationSequenceCronMock).toHaveBeenCalledTimes(1);
    expect(flushGroupDecisionSyncsMock).toHaveBeenCalledTimes(1);
    expect(await response.json()).toEqual({
      ok: true,
      evaluated: 0,
      sent: 0,
      groupSync: { flushed: 0 },
    });
  });
});
