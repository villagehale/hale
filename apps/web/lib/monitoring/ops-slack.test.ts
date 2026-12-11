import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OPS_SLACK_CHANNEL_DEFAULT, opsSlackMissing, postOpsSlack } from './ops-slack';

/**
 * Service alerts page Slack #ops. The founder phone is not a configuration of this
 * module: a set FOUNDER_ALERT_PHONE must not produce a Twilio request, and a missing
 * webhook is a named skip rather than a fallback SMS.
 */

const WEBHOOK = 'https://hooks.slack.com/services/T000/B000/secret';

interface Call {
  url: string;
  body: string;
  headers: Record<string, string>;
}

function recorder(status = 200): { calls: Call[]; fetch: typeof fetch } {
  const calls: Call[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    calls.push({
      url: String(input),
      body: String(init?.body ?? ''),
      headers: (init?.headers ?? {}) as Record<string, string>,
    });
    return new Response(status === 200 ? 'ok' : 'nope', { status });
  };
  return { calls, fetch: fetchImpl };
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubEnv('VERCEL_ENV', 'production');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('postOpsSlack', () => {
  it('posts the alert text to #ops and does not call Twilio', async () => {
    vi.stubEnv('OPS_SLACK_WEBHOOK_URL', WEBHOOK);
    vi.stubEnv('FOUNDER_ALERT_PHONE', '+14165550111');
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const { calls, fetch } = recorder();

    const outcome = await postOpsSlack('Hale: inbound webhook failing. 2 alerts.', fetch);

    expect(outcome).toBe('sent');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(WEBHOOK);
    expect(calls[0]?.headers['content-type']).toBe('application/json');
    expect(JSON.parse(calls[0]?.body ?? '')).toEqual({
      text: 'Hale: inbound webhook failing. 2 alerts.',
      channel: OPS_SLACK_CHANNEL_DEFAULT,
    });
    expect(calls[0]?.url).not.toContain('api.twilio.com');
    expect(calls[0]?.body).not.toContain('+14165550111');
    expect(info).not.toHaveBeenCalled();
  });

  it('honors SLACK_OPS_CHANNEL when set', async () => {
    vi.stubEnv('OPS_SLACK_WEBHOOK_URL', WEBHOOK);
    vi.stubEnv('SLACK_OPS_CHANNEL', 'C0OVERRIDE');
    const { calls, fetch } = recorder();

    await postOpsSlack('hello', fetch);

    expect(JSON.parse(calls[0]?.body ?? '')).toMatchObject({ channel: 'C0OVERRIDE' });
  });

  it('names a missing webhook and sends nothing', async () => {
    vi.stubEnv('FOUNDER_ALERT_PHONE', '+14165550111');
    const { calls, fetch } = recorder();

    const outcome = await postOpsSlack('Hale ALERT', fetch);

    expect(outcome).toBe('skipped_not_configured');
    expect(opsSlackMissing()).toEqual(['OPS_SLACK_WEBHOOK_URL']);
    expect(calls).toHaveLength(0);
    expect(console.error).toHaveBeenCalled();
  });

  it('refuses a non-https webhook URL instead of posting the alert elsewhere', async () => {
    vi.stubEnv('OPS_SLACK_WEBHOOK_URL', 'http://hooks.slack.com/services/T/B/X');
    const { calls, fetch } = recorder();

    expect(await postOpsSlack('Hale ALERT', fetch)).toBe('skipped_not_configured');
    expect(calls).toHaveLength(0);
  });

  it('reports a refused webhook as failed', async () => {
    vi.stubEnv('OPS_SLACK_WEBHOOK_URL', WEBHOOK);
    const { calls, fetch } = recorder(403);

    expect(await postOpsSlack('Hale ALERT', fetch)).toBe('failed');
    expect(calls).toHaveLength(1);
    expect(console.error).toHaveBeenCalled();
  });

  it('never throws when the network is gone', async () => {
    vi.stubEnv('OPS_SLACK_WEBHOOK_URL', WEBHOOK);
    const fetchImpl: typeof fetch = async () => {
      throw new Error('ECONNREFUSED');
    };

    await expect(postOpsSlack('Hale ALERT', fetchImpl)).resolves.toBe('failed');
  });

  it.each(['preview', 'development', ''] as const)(
    'VERCEL_ENV=%j posts nothing and logs deploy ids without the message',
    async (vercelEnv) => {
      vi.stubEnv('VERCEL_ENV', vercelEnv);
      vi.stubEnv('VERCEL_DEPLOYMENT_ID', 'dpl_test_deploy');
      vi.stubEnv('SLACK_OPS_CHANNEL', 'C0TESTCHAN');
      vi.stubEnv('OPS_SLACK_WEBHOOK_URL', WEBHOOK);
      const info = vi.spyOn(console, 'info').mockImplementation(() => {});
      const body = 'the secret phrase about nap time';
      const phone = '+14165550199';
      const { calls, fetch } = recorder();

      const outcome = await postOpsSlack(
        `Hale: ops page. site proactive_decider_failed. reason model_failed. ${body} ${phone}`,
        fetch,
      );

      expect(outcome).toBe('skipped_not_production');
      expect(calls).toHaveLength(0);
      expect(info).toHaveBeenCalledTimes(1);
      expect(info).toHaveBeenCalledWith(
        {
          env: vercelEnv === '' ? 'unset' : vercelEnv,
          deploymentId: 'dpl_test_deploy',
          channel: 'C0TESTCHAN',
        },
        'ops slack: withheld outside production',
      );
      const logged = JSON.stringify(info.mock.calls);
      expect(logged).not.toContain(body);
      expect(logged).not.toContain(phone);
      expect(logged).not.toContain('14165550199');
      expect(logged).not.toContain(WEBHOOK);
      expect(logged).not.toContain('proactive_decider_failed');
      expect(logged).not.toContain('model_failed');
    },
  );

  it('an unsent parent turn pages from preview', async () => {
    vi.stubEnv('VERCEL_ENV', 'preview');
    vi.stubEnv('OPS_SLACK_WEBHOOK_URL', WEBHOOK);
    const { calls, fetch } = recorder();

    const outcome = await postOpsSlack(
      'onboarding friend voice unsent step=schedule reason=unusable',
      fetch,
      { outsideProduction: true },
    );

    expect(outcome).toBe('sent');
    expect(calls).toHaveLength(1);
    expect(JSON.parse(calls[0]?.body ?? '').text).toContain('step=schedule');
  });

  it('an unset VERCEL_ENV posts nothing', async () => {
    // biome-ignore lint/performance/noDelete: process.env only unsets with delete
    delete process.env.VERCEL_ENV;
    vi.stubEnv('VERCEL_DEPLOYMENT_ID', 'dpl_local');
    vi.stubEnv('OPS_SLACK_WEBHOOK_URL', WEBHOOK);
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const { calls, fetch } = recorder();

    await expect(postOpsSlack('Hale: ops page. site loop_silent.', fetch)).resolves.toBe(
      'skipped_not_production',
    );

    expect(calls).toHaveLength(0);
    expect(info).toHaveBeenCalledWith(
      {
        env: 'unset',
        deploymentId: 'dpl_local',
        channel: OPS_SLACK_CHANNEL_DEFAULT,
      },
      'ops slack: withheld outside production',
    );
  });
});
