import { afterEach, describe, expect, it, vi } from 'vitest';
import { passportAckSeesReplyEnabled } from './ack-sees-reply';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('HALE_PASSPORT_ACK_SEES_REPLY', () => {
  it('is on only for the exact string true', () => {
    vi.stubEnv('HALE_PASSPORT_ACK_SEES_REPLY', 'true');
    expect(passportAckSeesReplyEnabled('family')).toBe(true);
  });

  it.each(['', 'true\n', 'TRUE', 'on', '1'])('stays off for %j', (value) => {
    vi.stubEnv('HALE_PASSPORT_ACK_SEES_REPLY', value);
    expect(passportAckSeesReplyEnabled('family')).toBe(false);
  });

  it('stays off when the variable is unset', () => {
    vi.stubEnv('HALE_PASSPORT_ACK_SEES_REPLY', undefined);
    expect(passportAckSeesReplyEnabled('family')).toBe(false);
  });
});
