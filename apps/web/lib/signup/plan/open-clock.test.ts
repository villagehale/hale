import { describe, expect, it } from 'vitest';
import { familyNoticeZone, loginOrgName, noticeOpensAt, providerNoticeZone } from './open-clock';

const PROOF = new Date('2026-12-10T20:06:01.313Z');
const TORONTO_URL =
  'https://anc.ca.apm.activecommunities.com/toronto/activity/search/detail/207168';
const TORONTO_HOST = 'anc.ca.apm.activecommunities.com';

describe('notice open clock', () => {
  it('states a Toronto open as Thu Dec 10 at 3:06 PM, even when the stored zone is UTC', () => {
    const opens = noticeOpensAt(PROOF, 'UTC', TORONTO_URL, TORONTO_HOST);
    expect(opens.timeZone).toBe('America/Toronto');
    expect(opens.local).toBe('Thu Dec 10 at 3:06 PM');
    expect(`Registration opens ${opens.local}.`).toBe('Registration opens Thu Dec 10 at 3:06 PM.');
    expect(opens.local).not.toContain('UTC');
  });

  it('uses the family zone, and names it when it is not the provider zone', () => {
    const opens = noticeOpensAt(PROOF, 'America/Los_Angeles', TORONTO_URL, TORONTO_HOST);
    expect(opens.timeZone).toBe('America/Los_Angeles');
    expect(opens.local).toBe('Thu Dec 10 at 12:06 PM PST');
  });

  it("restates the open in the family's zone", () => {
    // 12:00Z on 1 December is 6:00 in Chicago (CST, UTC-6) and 7:00 in New York (EST, UTC-5).
    const at = new Date('2026-12-01T12:00:00.000Z');
    expect(noticeOpensAt(at, 'America/Chicago', TORONTO_URL, TORONTO_HOST).local).toContain('6:00');
    expect(noticeOpensAt(at, 'America/New_York', TORONTO_URL, TORONTO_HOST).local).toContain(
      '7:00',
    );
  });

  it('keeps a real family zone that matches the provider, with no abbreviation', () => {
    expect(noticeOpensAt(PROOF, 'America/Toronto', TORONTO_URL, TORONTO_HOST).local).toBe(
      'Thu Dec 10 at 3:06 PM',
    );
  });

  it('falls through an unusable stored zone to the provider, then Toronto', () => {
    expect(familyNoticeZone('UTC', 'America/Denver')).toBe('America/Denver');
    expect(familyNoticeZone('Not/A_Zone', 'America/Denver')).toBe('America/Denver');
    expect(familyNoticeZone('UTC', 'UTC')).toBe('America/Toronto');
    expect(providerNoticeZone(TORONTO_URL, TORONTO_HOST)).toBe('America/Toronto');
    expect(
      providerNoticeZone(
        'https://anc.apm.activecommunities.com/denver/activity/search',
        'anc.apm.activecommunities.com',
      ),
    ).toBe('America/Denver');
    expect(
      providerNoticeZone(
        'https://cityofmarkham.perfectmind.com/x',
        'cityofmarkham.perfectmind.com',
      ),
    ).toBe('America/Toronto');
  });
});

describe('login organization name', () => {
  it('names the ActiveNet organization, not the host', () => {
    expect(loginOrgName(TORONTO_URL, TORONTO_HOST)).toBe('City of Toronto');
    expect(
      loginOrgName(
        'https://anc.apm.activecommunities.com/denver/home',
        'anc.apm.activecommunities.com',
      ),
    ).toBe('Denver');
  });

  it('is null for an unknown ActiveNet town and for any other host', () => {
    expect(
      loginOrgName(
        'https://anc.ca.apm.activecommunities.com/exampleville/activity/detail/1',
        TORONTO_HOST,
      ),
    ).toBeNull();
    expect(
      loginOrgName('https://haltonhills.perfectmind.com/Clients/x', 'haltonhills.perfectmind.com'),
    ).toBeNull();
    expect(loginOrgName(null, TORONTO_HOST)).toBeNull();
  });
});
