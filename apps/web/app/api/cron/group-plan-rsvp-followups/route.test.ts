import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** The hourly group-plan door runs the calendar lines a turn left owed, and the follow-ups. */

const retryMock = vi.fn();
const followupsMock = vi.fn();

vi.mock('~/lib/channel/linq/group-plan-rsvp/inbound', () => ({
  retryOwedCalendars: (...args: unknown[]) => retryMock(...args),
}));
vi.mock('~/lib/channel/linq/group-plan-rsvp/followups', () => ({
  runGroupPlanFollowups: (...args: unknown[]) => followupsMock(...args),
}));
vi.mock('~/lib/channel/linq/group-plan-rsvp/store', () => ({
  createPostgresGroupPlanRsvpStore: () => ({}),
}));
vi.mock('~/lib/telemetry/langfuse', () => ({ flushTelemetry: async () => {} }));
vi.mock('~/lib/cron/heartbeat', () => ({ stampCronHeartbeat: async () => {} }));
vi.mock('~/lib/db', () => ({ db: () => ({ name: 'db' }) }));

const SECRET = 'test-cron-secret';
const call = async (authorization = `Bearer ${SECRET}`) => {
  const { GET } = await import('./route');
  return GET(
    new Request('https://app.example.com/api/cron/group-plan-rsvp-followups', {
      headers: { authorization },
    }),
  );
};

describe('GET /api/cron/group-plan-rsvp-followups', () => {
  beforeEach(() => {
    vi.stubEnv('CRON_SECRET', SECRET);
    vi.stubEnv('VERCEL_ENV', '');
    vi.stubEnv('LINQ_GROUP_PLAN_RSVP_ENABLED', 'true');
    retryMock.mockReset().mockResolvedValue({ owed: 2 });
    followupsMock.mockReset().mockResolvedValue({ evaluated: 1, sent: 1 });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('does nothing without the secret', async () => {
    expect((await call('Bearer wrong')).status).toBe(401);
    expect(retryMock).not.toHaveBeenCalled();
  });

  it('runs both and answers both', async () => {
    expect(await (await call()).json()).toEqual({
      ok: true,
      evaluated: 1,
      sent: 1,
      calendars: { owed: 2 },
    });
    expect(retryMock).toHaveBeenCalledWith({ database: { name: 'db' }, now: expect.any(Date) });
  });

  it('a calendar run that cannot read does not stop the follow-ups, and says it failed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    retryMock.mockRejectedValue(new Error('unreadable'));
    expect(await (await call()).json()).toMatchObject({ sent: 1, calendars: 'failed' });
  });

  it('follow-ups that throw do not stop the calendar run', async () => {
    followupsMock.mockRejectedValue(new Error('unreadable'));
    await expect(call()).rejects.toThrow('unreadable');
    expect(retryMock).toHaveBeenCalledTimes(1);
  });

  it('is dark with the plan flag off', async () => {
    vi.stubEnv('LINQ_GROUP_PLAN_RSVP_ENABLED', '');
    expect(await (await call()).json()).toMatchObject({ dark: true });
    expect(retryMock).not.toHaveBeenCalled();
  });
});
