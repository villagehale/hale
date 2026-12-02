import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The failure-page cron door: nothing — no ledger read, no Slack post — happens
 * for a caller without the cron secret, and the sweep's counts are the route's
 * whole answer.
 */

const pageFailureAlertsMock = vi.fn();
const settleStrandedMock = vi.fn();
const pageDroppedMock = vi.fn();
const sweepDuplicatesMock = vi.fn();
const pager = { page: async () => 'paged' as const };

vi.mock('~/lib/monitoring/failure-page', () => ({
  pageFailureAlerts: (...args: unknown[]) => pageFailureAlertsMock(...args),
  failurePageOpsPager: () => pager,
}));
vi.mock('~/lib/channel/parent-send', () => ({
  settleStrandedParentSends: (...args: unknown[]) => settleStrandedMock(...args),
}));
vi.mock('~/lib/billing/notices/owed-page', () => ({
  pageDroppedNotices: (...args: unknown[]) => pageDroppedMock(...args),
}));
vi.mock('~/lib/billing/duplicate-purchase', () => ({
  sweepDuplicatePurchases: (...args: unknown[]) => sweepDuplicatesMock(...args),
}));
vi.mock('~/lib/db', () => ({ db: () => ({}) }));

const SECRET = 'test-cron-secret';

function request(headers: Record<string, string> = { authorization: `Bearer ${SECRET}` }): Request {
  return new Request('https://app.example.com/api/cron/failure-page', { headers });
}

describe('GET /api/cron/failure-page', () => {
  beforeEach(() => {
    process.env.CRON_SECRET = SECRET;
    pageFailureAlertsMock.mockReset();
    settleStrandedMock.mockReset();
    pageDroppedMock.mockReset();
    sweepDuplicatesMock.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    Reflect.deleteProperty(process.env, 'CRON_SECRET');
  });

  it('answers 401 and does nothing without the secret', async () => {
    const { GET } = await import('./route');

    const response = await GET(request({}));

    expect(response.status).toBe(401);
    expect(pageFailureAlertsMock).not.toHaveBeenCalled();
    expect(settleStrandedMock).not.toHaveBeenCalled();
    expect(sweepDuplicatesMock).not.toHaveBeenCalled();
  });

  it('answers 401 and does nothing on a wrong bearer token', async () => {
    const { GET } = await import('./route');

    const response = await GET(request({ authorization: 'Bearer wrong' }));

    expect(response.status).toBe(401);
    expect(pageFailureAlertsMock).not.toHaveBeenCalled();
    expect(settleStrandedMock).not.toHaveBeenCalled();
    expect(sweepDuplicatesMock).not.toHaveBeenCalled();
  });

  it('runs the sweep and answers its counts', async () => {
    const { GET } = await import('./route');
    pageFailureAlertsMock.mockResolvedValue({
      turns: { posted: 1, deduped: 0, failed: 0 },
      firstHellos: { posted: 0, deduped: 0, failed: 0 },
      providerIncidents: { posted: 0, deduped: 0, failed: 0 },
      deadLetters: { posted: 0, deduped: 0, failed: 0 },
      deferredPileups: { posted: 0, deduped: 0, failed: 0 },
      optOutHolds: { posted: 0, deduped: 0, failed: 0 },
    });

    settleStrandedMock.mockResolvedValue(2);
    pageDroppedMock.mockResolvedValue(3);
    sweepDuplicatesMock.mockResolvedValue({ ended: 1, open: 0, busy: 0, failed: 0 });

    const response = await GET(request());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      turns: { posted: 1, deduped: 0, failed: 0 },
      firstHellos: { posted: 0, deduped: 0, failed: 0 },
      providerIncidents: { posted: 0, deduped: 0, failed: 0 },
      deadLetters: { posted: 0, deduped: 0, failed: 0 },
      deferredPileups: { posted: 0, deduped: 0, failed: 0 },
      optOutHolds: { posted: 0, deduped: 0, failed: 0 },
      strandedSends: 2,
      droppedNotices: 3,
      duplicatePurchases: { ended: 1, open: 0, busy: 0, failed: 0 },
    });
    expect(sweepDuplicatesMock).toHaveBeenCalledWith({}, { now: expect.any(Date), pager });
    expect(pageDroppedMock).toHaveBeenCalledWith({}, { now: expect.any(Date), pager });
    expect(pageFailureAlertsMock).toHaveBeenCalledTimes(1);
    expect(settleStrandedMock).toHaveBeenCalledWith(
      {},
      {
        now: expect.any(Date),
        pager,
        groupTemplateKeys: [
          'linq:coparent_calendar_ask',
          'linq:coparent_gmail_ask',
          'linq:group_kid_event',
          'linq:group_followup',
          'linq:group_conflict',
          'linq:group_clash',
          'linq:group_handoff',
          'linq:group_who_takes',
        ],
        parentTemplateKeys: ['connector:fresh_link', 'parent_name_ask', 'parent_name_confirm'],
      },
    );
  });

  it('answers the rest when the dropped billing texts cannot be read, and says so', async () => {
    const { GET } = await import('./route');
    const said = vi.spyOn(console, 'error').mockImplementation(() => {});
    pageFailureAlertsMock.mockResolvedValue({ turns: { posted: 1, deduped: 0, failed: 0 } });
    settleStrandedMock.mockResolvedValue(0);
    pageDroppedMock.mockRejectedValue(new TypeError('the statement names a parent'));

    const response = await GET(request());

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      turns: { posted: 1 },
      droppedNotices: 'failed',
    });
    expect(said.mock.calls[0]).toEqual([
      { err: 'TypeError' },
      'failure page: the dropped billing notices could not be read',
    ]);
  });

  it('runs the duplicate purchases last, and answers the rest when they cannot be read', async () => {
    const { GET } = await import('./route');
    const said = vi.spyOn(console, 'error').mockImplementation(() => {});
    pageFailureAlertsMock.mockResolvedValue({ turns: { posted: 1, deduped: 0, failed: 0 } });
    settleStrandedMock.mockResolvedValue(2);
    pageDroppedMock.mockResolvedValue(3);
    sweepDuplicatesMock.mockImplementation(async () => {
      expect(pageFailureAlertsMock).toHaveBeenCalledTimes(1);
      expect(settleStrandedMock).toHaveBeenCalledTimes(1);
      expect(pageDroppedMock).toHaveBeenCalledTimes(1);
      throw new TypeError('the statement names a parent');
    });

    const response = await GET(request());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      turns: { posted: 1, deduped: 0, failed: 0 },
      strandedSends: 2,
      droppedNotices: 3,
      duplicatePurchases: 'failed',
    });
    expect(said.mock.calls[0]).toEqual([
      { err: 'TypeError' },
      'failure page: the duplicate purchases could not be read',
    ]);
  });
});
