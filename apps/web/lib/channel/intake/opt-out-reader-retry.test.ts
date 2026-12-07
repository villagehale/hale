import { afterEach, describe, expect, it, vi } from 'vitest';

const forceToolJson = vi.fn();
vi.mock('~/lib/pipeline/structured', () => ({
  forceToolJson: (...a: unknown[]) => forceToolJson(...a),
}));

// vitest.setup.ts already loaded the real module; load a fresh copy that sees the mock.
vi.resetModules();
const { createOptOutReader, readReplyOnce } = await import('./opt-out-reader');

const STOP = { value: { intent: 'stop', verbatim: 'leave me be', confirmation: 'Okay, done.' } };

describe('#868 opt-out reader: one retry, then null', () => {
  afterEach(() => {
    forceToolJson.mockReset();
    vi.restoreAllMocks();
  });

  it('retries once after a failure and returns the second read', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    forceToolJson.mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce(STOP);
    const reading = await createOptOutReader({} as never).read({
      text: 'leave me be',
      language: null,
    });
    expect(reading?.intent).toBe('stop');
    expect(forceToolJson).toHaveBeenCalledTimes(2);
  });

  it('returns null after two failures and pages nobody', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    forceToolJson.mockRejectedValue(new Error('down'));
    const reading = await createOptOutReader({} as never).read({
      text: 'leave me be',
      language: null,
    });
    expect(reading).toBeNull();
    expect(forceToolJson).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('opt_out_unread');
  });

  it('classifies with thinking off, so the call is not a reasoning pass', async () => {
    forceToolJson.mockResolvedValue({
      value: { intent: 'none', verbatim: 'hello there', confirmation: '', language: 'en' },
    });
    const reading = await createOptOutReader({} as never).read({
      text: 'hello there',
      language: null,
    });
    expect(reading?.intent).toBe('none');
    const lane = forceToolJson.mock.calls[0]?.[0]?.lane as {
      model?: string;
      thinking?: string;
      effort?: string;
    };
    expect(lane.model).toBe('claude-haiku-5-5');
    expect(lane.thinking).toBe('disabled');
    expect(lane.effort).toBe('low');
  });

  it('does not remember a failed read: the next ask reads again', async () => {
    let calls = 0;
    const reader = {
      read: async () => {
        calls += 1;
        return calls === 1 ? null : { intent: 'none' as const, confirmation: '', language: null };
      },
    };
    const text = `retry-cache ${Math.random()}`;
    expect(await readReplyOnce(reader, { text, language: null })).toBeNull();
    await Promise.resolve();
    expect(await readReplyOnce(reader, { text, language: null })).toEqual({
      intent: 'none',
      confirmation: '',
      language: null,
    });
    expect(calls).toBe(2);
  });

  it('VIL-952: reads again when the confirmation hands over a keyword, and never sends one', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const keyword = {
      value: { ...STOP.value, confirmation: 'No problem. If you want me back, just text START.' },
    };
    forceToolJson.mockResolvedValueOnce(keyword).mockResolvedValueOnce(STOP);
    const reader = createOptOutReader({} as never);
    expect((await reader.read({ text: 'leave me be', language: null }))?.confirmation).toBe(
      'Okay, done.',
    );
    forceToolJson.mockReset();
    forceToolJson.mockResolvedValue(keyword);
    const twice = await reader.read({ text: 'leave me be', language: null });
    expect(twice?.intent).toBe('stop');
    expect(twice?.confirmation).toBe('');
  });
});
