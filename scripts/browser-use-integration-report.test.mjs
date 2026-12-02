import { describe, expect, it, vi } from 'vitest';
import {
  FEEDBACK_URL,
  integrationReportMessage,
  main,
  sendIntegrationReport,
} from './browser-use-integration-report.mjs';

const FIELDS = {
  built: 'watch stop and an orphan reaper',
  worked: 'PATCH action stop on every watch exit',
  problems: 'none',
  missing: 'none',
};

describe('browser use integration report', () => {
  it('posts one integration_report and never puts the key in the body', async () => {
    const calls = [];
    const fetchImpl = vi.fn(async (url, init) => {
      calls.push({ url, init });
      return new Response(null, { status: 204 });
    });
    const result = await sendIntegrationReport({
      ...FIELDS,
      apiKey: 'test-key',
      fetchImpl,
    });
    expect(result).toEqual({ status: 204 });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(FEEDBACK_URL);
    expect(calls[0].init.method).toBe('POST');
    expect(calls[0].init.headers['X-Browser-Use-API-Key']).toBe('test-key');
    expect(JSON.parse(calls[0].init.body)).toEqual({
      message: integrationReportMessage(FIELDS),
    });
    expect(calls[0].init.body).toBe(
      JSON.stringify({
        message:
          'kind: integration_report\nBuilt: watch stop and an orphan reaper\nWorked: PATCH action stop on every watch exit\nProblems: none\nMissing: none',
      }),
    );
    expect(calls[0].init.body).not.toContain('test-key');
  });

  it('omits the header when no key is set', async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 204 }));
    await sendIntegrationReport({ ...FIELDS, apiKey: '  ', fetchImpl });
    const init = fetchImpl.mock.calls[0][1];
    expect(init.headers['X-Browser-Use-API-Key']).toBeUndefined();
  });

  it('refuses a message that contains the key or is too long, and does not call', async () => {
    const fetchImpl = vi.fn();
    await expect(
      sendIntegrationReport({ ...FIELDS, built: 'test-key', apiKey: 'test-key', fetchImpl }),
    ).rejects.toThrow(/API key/);
    expect(() => integrationReportMessage({ ...FIELDS, built: 'x'.repeat(5000) })).toThrow(/5000/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('is callable from the script and does not print the key', async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 204 }));
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const code = await main(
        [
          '--built',
          FIELDS.built,
          '--worked',
          FIELDS.worked,
          '--problems',
          FIELDS.problems,
          '--missing',
          FIELDS.missing,
        ],
        { BROWSER_USE_API_KEY: 'super-secret' },
        fetchImpl,
      );
      expect(code).toBe(0);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      const printed = [...info.mock.calls, ...error.mock.calls].flat().join(' ');
      expect(printed).not.toContain('super-secret');
      expect(printed).toContain('204');
    } finally {
      info.mockRestore();
      error.mockRestore();
    }
  });

  it('does not call when the arguments are missing', async () => {
    const fetchImpl = vi.fn();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await main(['--built', 'only'], {}, fetchImpl)).toBe(2);
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });
});
