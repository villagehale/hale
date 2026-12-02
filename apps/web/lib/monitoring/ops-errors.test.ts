import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  composeOpsErrorsSection,
  readOpsErrorsFromPosthog,
  resetOpsErrorReaderForTests,
} from './ops-errors';

const END = new Date('2026-10-12T13:00:00.000Z');
const ISSUE = '0b7c9a52-3f1e-4d8a-9c2b-5e6f7a8b9c0d';
const PHONE = '+16475551234';

function posthog(
  rows: unknown[][],
  columns = ['fp', 'lane', 'parents_hit', 'day_count', 'prior_count', 'issue_id'],
) {
  const fetchImpl = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
    Response.json({ columns, results: rows }, { status: 200 }),
  );
  return fetchImpl;
}

afterEach(() => {
  resetOpsErrorReaderForTests();
  vi.unstubAllEnvs();
});

describe('readOpsErrorsFromPosthog', () => {
  it('is not_configured without a personal key, and does not call the network', async () => {
    const fetchImpl = vi.fn();
    await expect(
      readOpsErrorsFromPosthog(END, { POSTHOG_HOST: 'https://us.i.posthog.com' }, fetchImpl),
    ).resolves.toEqual({ status: 'not_configured' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('keeps new issues and spikes, with a link this module built', async () => {
    const fetchImpl = posthog([
      ['AgentError_coach_apology_sent', 'coach', 4, 4, 0, ISSUE],
      ['AgentError_drain_pg_23505', 'drain', 12, 12, 14, ISSUE],
      ['AgentError_coach_model_unreachable', 'coach', 2, 2, 20, ISSUE],
      [`AgentError_coach_${PHONE.slice(1)}`, 'coach', 1, 3, 0, 'not-a-uuid'],
    ]);
    const report = await readOpsErrorsFromPosthog(
      END,
      {
        POSTHOG_PERSONAL_API_KEY: 'phx_test',
        POSTHOG_PROJECT_ID: '486181',
        POSTHOG_HOST: 'https://us.i.posthog.com',
      },
      fetchImpl,
    );

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(url).toBe('https://us.posthog.com/api/projects/486181/query/');
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer phx_test');
    const body = JSON.parse(String(init?.body)) as { query: { query: string } };
    expect(body.query.query).toContain("event = '$exception'");
    expect(body.query.query).toContain('2026-10-11 13:00:00');
    expect(body.query.query).not.toContain(PHONE);

    expect(report).toEqual({
      status: 'ok',
      issues: [
        {
          kind: 'new',
          name: 'AgentError_coach_apology_sent',
          count: 4,
          baseline: 0,
          lane: 'coach',
          parents: 'hit',
          href: `https://us.posthog.com/project/486181/error_tracking/${ISSUE}`,
        },
        {
          kind: 'new',
          name: 'unclassified',
          count: 3,
          baseline: 0,
          lane: 'coach',
          parents: 'hit',
          href: 'https://us.posthog.com/project/486181/error_tracking',
        },
        {
          kind: 'spike',
          name: 'AgentError_drain_pg_23505',
          count: 12,
          baseline: 14,
          lane: 'drain',
          parents: 'hit',
          href: `https://us.posthog.com/project/486181/error_tracking/${ISSUE}`,
        },
      ],
    });
    if (report.status !== 'ok') return;
    const section = composeOpsErrorsSection(report);
    expect(section).toContain('Errors (24h): 2 new, 1 spiked');
    expect(section).toContain(
      `new AgentError_coach_apology_sent x4 lane coach parents hit https://us.posthog.com/project/486181/error_tracking/${ISSUE}`,
    );
    expect(section).toContain(
      'spike AgentError_drain_pg_23505 x12 vs 14/7d lane drain parents hit',
    );
    expect(section).not.toContain(PHONE.slice(1));
  });

  it('names a failed read unavailable', async () => {
    const fetchImpl = vi.fn(async () => new Response('no', { status: 500 }));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(
      readOpsErrorsFromPosthog(
        END,
        { POSTHOG_PERSONAL_API_KEY: 'phx_test', POSTHOG_HOST: 'https://us.posthog.com' },
        fetchImpl,
      ),
    ).resolves.toEqual({ status: 'unavailable' });
    expect(composeOpsErrorsSection({ status: 'unavailable' })).toBe('Errors: unavailable');
    expect(composeOpsErrorsSection({ status: 'not_configured' })).toBe('Errors: not_configured');
    expect(composeOpsErrorsSection({ status: 'ok', issues: [] })).toBe('Errors (24h): none');
  });
});
