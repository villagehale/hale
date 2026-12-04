import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  consentReplyPrompt,
  consentReplyUserMessage,
  createConsentReader,
  readConsent,
  toConsentReading,
} from './consent-reply';

describe('toConsentReading', () => {
  it('keeps a verdict and a target, and drops anything else', () => {
    expect(toConsentReading({ verdict: 'yes', target: 'none' })).toEqual({
      verdict: 'yes',
      target: 'none',
    });
    expect(toConsentReading({ verdict: 'maybe', target: 'none' })).toBeNull();
    expect(toConsentReading({ verdict: 'yes', target: 'both' })).toBeNull();
    expect(toConsentReading({})).toBeNull();
  });
});

describe('createConsentReader', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('names a missing client and does not log the parent text', async () => {
    const logged = vi.spyOn(console, 'info').mockImplementation(() => {});
    const reader = createConsentReader(() => {
      throw new Error('no key');
    });
    const text = 'نعم، أرسل الملاحظة';
    await expect(reader.read({ question: 'founder_welcome', text })).resolves.toBeNull();
    expect(JSON.stringify(logged.mock.calls)).toContain('client_unavailable');
    expect(JSON.stringify(logged.mock.calls)).not.toContain(text);
  });
});

describe('consentReplyUserMessage', () => {
  it('includes Hale last line only when one was passed', () => {
    expect(JSON.parse(consentReplyUserMessage({ question: 'intro', text: '你找一下啊' }))).toEqual({
      question: 'intro',
      text: '你找一下啊',
    });
    expect(
      JSON.parse(
        consentReplyUserMessage({
          question: 'intro',
          text: '你找一下啊',
          lastHaleMessage: 'Send the registration page.',
        }),
      ),
    ).toEqual({
      question: 'intro',
      text: '你找一下啊',
      lastHaleMessage: 'Send the registration page.',
    });
  });
});

describe('readConsent', () => {
  it('names a missing reader and does not log the parent text', async () => {
    const logged = vi.spyOn(console, 'info').mockImplementation(() => {});
    const text = '帮我介绍附近的家庭';
    await expect(readConsent(undefined, { question: 'intro', text })).resolves.toBeNull();
    expect(JSON.stringify(logged.mock.calls)).toContain('not_configured');
    expect(JSON.stringify(logged.mock.calls)).not.toContain(text);
    logged.mockRestore();
  });
});

describe('consentReplyPrompt', () => {
  afterEach(() => {
    vi.stubEnv('INTAKE_KAT_WALK_ENABLED', undefined);
  });

  it('keeps the dark screen, and adds the intake reading only while the walk is lit', async () => {
    const dark = await consentReplyPrompt();
    expect(dark.extras).toEqual([]);
    vi.stubEnv('INTAKE_KAT_WALK_ENABLED', 'true');
    const lit = await consentReplyPrompt();
    expect(lit.system).toBe(dark.system);
    expect(lit.extras.join('\n')).toMatch(/neither/);
    expect(lit.extras.join('\n')).not.toMatch(/closed ones stay closed/);
    expect(lit.extras.join('\n')).not.toMatch(/Google shares/);
  });
});
