import { afterEach, describe, expect, it, vi } from 'vitest';
import { classifyAddresses, isActiveNetHost, reportedElsewhere } from './page-witness';

const BOOK = 'https://register.example-rec.test/Clients/BookMe4LandingPages/CoursesLandingPage';
const DENVER = 'https://anc.apm.activecommunities.com/denver/home';
const NEWPORT = 'https://anc.apm.activecommunities.com/cnbreg/home';
const TORONTO = 'https://anc.ca.apm.activecommunities.com/toronto/home';

describe('classifyAddresses', () => {
  it('a pristine blank is not a page, and a blank beside the payee is still the payee', () => {
    expect(classifyAddresses(['about:blank'], BOOK)).toBe('no_page');
    expect(classifyAddresses(['about:blank', `${new URL(BOOK).origin}/Checkout`], BOOK)).toBe(
      'payee_host',
    );
  });

  it('a data tab counts, alone or beside the payee', () => {
    expect(classifyAddresses(['data:text/html,x'], BOOK)).toBe('not_https');
    expect(classifyAddresses([`${new URL(BOOK).origin}/Checkout`, 'data:text/html,x'], BOOK)).toBe(
      'many_pages',
    );
    expect(classifyAddresses(['about:blank#kept'], BOOK)).toBe('not_https');
  });

  it('ActiveNet matches the platform host and the town path, not a town list', () => {
    expect(isActiveNetHost('anc.apm.activecommunities.com')).toBe(true);
    expect(isActiveNetHost('anc.ca.apm.activecommunities.com')).toBe(true);
    expect(isActiveNetHost('evilactivecommunities.com')).toBe(false);
    expect(
      classifyAddresses(['https://anc.apm.activecommunities.com/denver/checkout'], DENVER),
    ).toBe('payee_host');
    expect(
      classifyAddresses(['https://anc.apm.activecommunities.com/Denver/cart?x=1'], DENVER),
    ).toBe('payee_host');
    expect(
      classifyAddresses(['https://anc.apm.activecommunities.com/cnbreg/checkout'], DENVER),
    ).toBe('other_host');
    expect(classifyAddresses(['https://anc.apm.activecommunities.com/checkout'], DENVER)).toBe(
      'other_host',
    );
    expect(
      classifyAddresses(['https://anc.apm.activecommunities.com/denver/checkout'], NEWPORT),
    ).toBe('other_host');
    expect(
      classifyAddresses(['https://anc.ca.apm.activecommunities.com/toronto/checkout'], TORONTO),
    ).toBe('payee_host');
    expect(
      classifyAddresses(
        ['https://anc.ca.apm.activecommunities.com/toronto/newcart/checkout'],
        'https://ca.apm.activecommunities.com/toronto/activity/search/detail/219213',
      ),
    ).toBe('payee_host');
    expect(
      classifyAddresses(
        ['https://anc.ca.apm.activecommunities.com/mississauga/newcart/checkout'],
        'https://ca.apm.activecommunities.com/toronto/activity/search/detail/219213',
      ),
    ).toBe('other_host');
    expect(
      classifyAddresses(
        ['https://ca.apm.activecommunities.com.evil.example/toronto/newcart/checkout'],
        'https://ca.apm.activecommunities.com/toronto/activity/search/detail/219213',
      ),
    ).toBe('other_host');
    expect(classifyAddresses(['https://anc.apm.activecommunities.com/denver/home'], TORONTO)).toBe(
      'other_host',
    );
    expect(classifyAddresses([`${new URL(BOOK).origin}/Checkout`], BOOK)).toBe('payee_host');
  });

  it('a trailing dot is another host', () => {
    expect(classifyAddresses(['https://register.example-rec.test./Checkout'], BOOK)).toBe(
      'other_host',
    );
    expect(
      classifyAddresses(
        ['https://anc.ca.apm.activecommunities.com./toronto/newcart/checkout'],
        'https://ca.apm.activecommunities.com/toronto/activity/search/detail/219213',
      ),
    ).toBe('other_host');
  });

  it('a reported checkout on another town attaches to nothing', () => {
    expect(reportedElsewhere('https://anc.apm.activecommunities.com/cnbreg/checkout', DENVER)).toBe(
      true,
    );
    expect(reportedElsewhere('https://anc.apm.activecommunities.com/denver/checkout', DENVER)).toBe(
      false,
    );
    expect(reportedElsewhere(null, DENVER)).toBe(false);
  });

  it('path scope keeps a tab under the registration tenant', () => {
    const home = 'https://cityofvaughan.perfectmind.com/23970/Clients/BookMe4';
    const otherTenant = 'https://cityofvaughan.perfectmind.com/Checkout';
    const sameTenant = 'https://cityofvaughan.perfectmind.com/23970/Checkout';
    vi.stubEnv('SIGNUP_PATH_SCOPE_ENABLED', '');
    expect(classifyAddresses([otherTenant], home)).toBe('payee_host');
    vi.stubEnv('SIGNUP_PATH_SCOPE_ENABLED', 'true');
    expect(classifyAddresses([sameTenant], home)).toBe('payee_host');
    expect(classifyAddresses([otherTenant], home)).toBe('other_host');
    expect(reportedElsewhere(otherTenant, home)).toBe(true);
    expect(reportedElsewhere(sameTenant, home)).toBe(false);
    vi.stubEnv('SIGNUP_PATH_SCOPE_ENABLED', '');
    expect(
      classifyAddresses(['https://anc.apm.activecommunities.com/cnbreg/checkout'], DENVER),
    ).toBe('other_host');
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
});
