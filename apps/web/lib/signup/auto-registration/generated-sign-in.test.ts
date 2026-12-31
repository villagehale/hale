import { describe, expect, it } from 'vitest';
import {
  activationFollowBindings,
  decideGeneratedSignIn,
  generatedSignInBindings,
  storedGeneratedAccount,
} from './generated-sign-in';

const ACCOUNT = 'https://anc.ca.apm.activecommunities.com/toronto/activity/search/detail/123';
const SAME_ORIGIN = 'https://anc.ca.apm.activecommunities.com/toronto/ActiveNet_Login';
const OTHER_TOWN = 'https://anc.ca.apm.activecommunities.com/mississauga/ActiveNet_Login';
const OTHER_DOMAIN = 'https://ca.activenetwork.com/servlet/login';
const USER = 'grace@example.test';
const PASSWORD = 'generated-password-fixture';

describe('decideGeneratedSignIn', () => {
  it('signs in with the generated credential on the same origin', () => {
    expect(
      decideGeneratedSignIn({
        accountPageUrl: ACCOUNT,
        signInPageUrl: SAME_ORIGIN,
        storedGeneratedAccount: true,
      }),
    ).toEqual({
      signIn: true,
      hosts: ['anc.ca.apm.activecommunities.com', 'ca.apm.activecommunities.com'],
    });
  });

  it('refuses a different origin', () => {
    expect(
      decideGeneratedSignIn({
        accountPageUrl: ACCOUNT,
        signInPageUrl: OTHER_DOMAIN,
        storedGeneratedAccount: true,
      }),
    ).toEqual({ signIn: false, reason: 'other_origin' });
  });

  it('refuses another ActiveNet town on the same host', () => {
    expect(
      decideGeneratedSignIn({
        accountPageUrl: ACCOUNT,
        signInPageUrl: OTHER_TOWN,
        storedGeneratedAccount: true,
      }),
    ).toEqual({ signIn: false, reason: 'other_origin' });
  });

  it('refuses when no stored credential exists', () => {
    expect(
      decideGeneratedSignIn({
        accountPageUrl: ACCOUNT,
        signInPageUrl: SAME_ORIGIN,
        storedGeneratedAccount: false,
      }),
    ).toEqual({ signIn: false, reason: 'no_credential' });
    expect(storedGeneratedAccount({ generatedAccount: true, username: USER, password: '' })).toBe(
      false,
    );
    expect(
      storedGeneratedAccount({ generatedAccount: false, username: USER, password: PASSWORD }),
    ).toBe(false);
  });

  it('allows the same registrable domain and a host-root login', () => {
    expect(
      decideGeneratedSignIn({
        accountPageUrl: 'https://www.amilia.com/en/register',
        signInPageUrl: 'https://amilia.com/login',
        storedGeneratedAccount: true,
      }).signIn,
    ).toBe(true);
    expect(
      decideGeneratedSignIn({
        accountPageUrl: ACCOUNT,
        signInPageUrl: 'https://anc.ca.apm.activecommunities.com/ActiveNet_Login',
        storedGeneratedAccount: true,
      }).signIn,
    ).toBe(true);
  });

  it('signs in on the ActiveNet activation host for the same town', () => {
    const account = 'https://anc.ca.apm.activecommunities.com/fixturetown/activity/search';
    expect(
      decideGeneratedSignIn({
        accountPageUrl: account,
        signInPageUrl: 'https://anprodca.active.com/fixturetown/login',
        storedGeneratedAccount: true,
      }),
    ).toEqual({
      signIn: true,
      hosts: [
        'anc.ca.apm.activecommunities.com',
        'ca.apm.activecommunities.com',
        'anprodca.active.com',
      ],
    });
    expect(
      decideGeneratedSignIn({
        accountPageUrl: account,
        signInPageUrl: 'https://anprod.active.com/fixturetown/login',
        storedGeneratedAccount: true,
      }).signIn,
    ).toBe(true);
  });

  it('refuses another town, a port, or userinfo on the activation host', () => {
    const account = 'https://anc.ca.apm.activecommunities.com/fixturetown/activity/search';
    expect(
      decideGeneratedSignIn({
        accountPageUrl: account,
        signInPageUrl: 'https://anprodca.active.com/othertown/login',
        storedGeneratedAccount: true,
      }),
    ).toEqual({ signIn: false, reason: 'other_origin' });
    for (const port of ['8443', '444', '443']) {
      expect(
        decideGeneratedSignIn({
          accountPageUrl: account,
          signInPageUrl: `https://anprodca.active.com:${port}/fixturetown/login`,
          storedGeneratedAccount: true,
        }).signIn,
        port,
      ).toBe(false);
    }
    expect(
      decideGeneratedSignIn({
        accountPageUrl: account,
        signInPageUrl: 'https://user:pass@anprodca.active.com/fixturetown/login',
        storedGeneratedAccount: true,
      }).signIn,
    ).toBe(false);
    expect(
      decideGeneratedSignIn({
        accountPageUrl: 'https://www.amilia.com/en/register',
        signInPageUrl: 'https://anprodca.active.com/fixturetown/login',
        storedGeneratedAccount: true,
      }).signIn,
    ).toBe(false);
    expect(
      decideGeneratedSignIn({
        accountPageUrl: 'https://www.amilia.com/en/register',
        signInPageUrl: 'https://www.amilia.com:8443/login',
        storedGeneratedAccount: true,
      }).signIn,
    ).toBe(false);
  });

  it('refuses http, a userinfo URL, and a page that was not read', () => {
    expect(
      decideGeneratedSignIn({
        accountPageUrl: ACCOUNT,
        signInPageUrl: 'http://anc.ca.apm.activecommunities.com/toronto/ActiveNet_Login',
        storedGeneratedAccount: true,
      }),
    ).toEqual({ signIn: false, reason: 'other_origin' });
    expect(
      decideGeneratedSignIn({
        accountPageUrl: ACCOUNT,
        signInPageUrl: 'https://user:pass@anc.ca.apm.activecommunities.com/toronto/ActiveNet_Login',
        storedGeneratedAccount: true,
      }),
    ).toEqual({ signIn: false, reason: 'other_origin' });
    expect(
      decideGeneratedSignIn({
        accountPageUrl: ACCOUNT,
        signInPageUrl: null,
        storedGeneratedAccount: true,
      }),
    ).toEqual({ signIn: false, reason: 'other_origin' });
  });
});

describe('generated sign-in bindings', () => {
  it('sends only the username and password, on the decided hosts', () => {
    const bindings = generatedSignInBindings({
      username: USER,
      password: PASSWORD,
      hosts: ['anc.ca.apm.activecommunities.com'],
    });
    expect(bindings.map((binding) => binding.alias)).toEqual([
      'provider_username',
      'provider_password',
    ]);
    expect(
      bindings.every((binding) =>
        binding.allowedDomains?.includes('anc.ca.apm.activecommunities.com'),
      ),
    ).toBe(true);
  });

  it('drops the password and totp from the activation follow-up', () => {
    const kept = activationFollowBindings([
      {
        alias: 'provider_username',
        source: { type: 'inline', value: USER },
        allowedDomains: ['anc.ca.apm.activecommunities.com'],
      },
      {
        alias: 'provider_password',
        source: { type: 'inline', value: PASSWORD },
        allowedDomains: ['anc.ca.apm.activecommunities.com'],
      },
      {
        alias: 'provider_totp',
        source: { type: 'inline', value: '123456' },
        allowedDomains: ['anc.ca.apm.activecommunities.com'],
      },
      {
        alias: 'provider_email_code',
        source: { type: 'inline', value: '000000' },
        allowedDomains: ['anc.ca.apm.activecommunities.com'],
      },
    ]);
    expect(kept?.map((binding) => binding.alias)).toEqual([
      'provider_username',
      'provider_email_code',
    ]);
  });
});
