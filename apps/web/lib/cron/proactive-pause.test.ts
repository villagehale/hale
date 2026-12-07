import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const stamp = vi.fn();
vi.mock('~/lib/db', () => ({ db: () => ({}) }));
vi.mock('~/lib/cron/heartbeat', () => ({ stampCronHeartbeat: (...a: unknown[]) => stamp(...a) }));

const { cronRoute } = await import('./auth');
const { loopSendEnabled } = await import('~/lib/loop/send');

/**
 * 2026-12-07 · the operator pause (PROACTIVE_SENDS_PAUSED) held every gated kind, but a
 * handful of jobs text on their own clock without the gate. Each of them is a
 * `proactive` cron: while paused its handler never runs, and its heartbeat still stamps.
 */
const PROACTIVE_CRONS = [
  'carpool-reminders',
  'group-plan-rsvp-followups',
  'intake-sitting-reminder',
  'party-reminders',
  'reminders',
  'secret-santa',
  'signup-plans',
  'social-watch',
];

function call(): Request {
  return new Request('https://hale.test/api/cron/x', {
    headers: { authorization: 'Bearer s3cret' },
  });
}

beforeEach(() => {
  vi.stubEnv('CRON_SECRET', 's3cret');
  stamp.mockReset();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('proactive crons under PROACTIVE_SENDS_PAUSED', () => {
  it('does not run a proactive handler while paused, and still stamps the heartbeat', async () => {
    vi.stubEnv('PROACTIVE_SENDS_PAUSED', 'true');
    const handler = vi.fn(async () => new Response('ran'));
    const response = await cronRoute('reminders', handler, { proactive: true })(call());
    expect(handler).not.toHaveBeenCalled();
    expect(await response.json()).toEqual({ ok: true, skipped: 'sends_paused' });
    expect(stamp).toHaveBeenCalledWith({}, 'reminders');
  });

  it('runs it when the pause is unset or not exactly true', async () => {
    for (const value of [undefined, 'true\n', 'false']) {
      vi.stubEnv('PROACTIVE_SENDS_PAUSED', value);
      const handler = vi.fn(async () => new Response('ran'));
      await cronRoute('reminders', handler, { proactive: true })(call());
      expect(handler).toHaveBeenCalledTimes(1);
    }
  });

  it('never holds a cron that is not proactive', async () => {
    vi.stubEnv('PROACTIVE_SENDS_PAUSED', 'true');
    const handler = vi.fn(async () => new Response('ran'));
    await cronRoute('unanswered', handler)(call());
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('marks every job that texts on its own clock as proactive', () => {
    const root = join(__dirname, '../../app/api/cron');
    const marked = readdirSync(root)
      .filter((name) =>
        readFileSync(join(root, name, 'route.ts'), 'utf8').includes('proactive: true'),
      )
      .sort();
    expect(marked).toEqual(PROACTIVE_CRONS);
  });

  it('holds the reminder loop send while paused, so a reminder already queued does not leave', () => {
    vi.stubEnv('LOOP_SEND_ENABLED', 'true');
    expect(loopSendEnabled()).toBe(true);
    vi.stubEnv('PROACTIVE_SENDS_PAUSED', 'true');
    expect(loopSendEnabled()).toBe(false);
  });
});
