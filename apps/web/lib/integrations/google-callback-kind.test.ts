import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GOOGLE_CONNECT_CAP_ENABLED_ENV,
  googleCallbackKind,
  googleOauthErrorCode,
} from './google-callback-kind';

describe('googleCallbackKind', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('treats every Google error as a decline while the flag is off', () => {
    vi.stubEnv(GOOGLE_CONNECT_CAP_ENABLED_ENV, 'false');
    expect(googleCallbackKind({ error: 'server_error', code: null })).toBe('declined');
    expect(googleCallbackKind({ error: 'access_denied', code: null })).toBe('declined');
    expect(googleCallbackKind({ error: null, code: null })).toBe('declined');
    expect(googleCallbackKind({ error: null, code: 'auth-code' })).toBe('proceed');
  });

  it('keeps access_denied as a decline, and any other error as unavailable, when lit', () => {
    vi.stubEnv(GOOGLE_CONNECT_CAP_ENABLED_ENV, 'true');
    expect(googleCallbackKind({ error: 'access_denied', code: null })).toBe('declined');
    expect(googleCallbackKind({ error: 'access_denied', code: 'auth-code' })).toBe('declined');
    expect(googleCallbackKind({ error: 'server_error', code: null })).toBe('unavailable');
    expect(googleCallbackKind({ error: 'org_internal', code: 'auth-code' })).toBe('unavailable');
    expect(googleCallbackKind({ error: null, code: null })).toBe('declined');
    expect(googleCallbackKind({ error: '', code: '' })).toBe('declined');
    expect(googleCallbackKind({ error: null, code: 'auth-code' })).toBe('proceed');
  });

  it('stores only a short error token', () => {
    expect(googleOauthErrorCode('server_error')).toBe('server_error');
    expect(googleOauthErrorCode('not a code')).toBe('unknown');
    expect(googleOauthErrorCode(null)).toBe('unknown');
  });
});
