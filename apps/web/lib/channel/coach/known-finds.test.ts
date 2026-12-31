import { describe, expect, it } from 'vitest';
import { linkRef } from './activity-links';
import {
  knownFindsForModel,
  mergeKnownFinds,
  providerItemIdFromUrl,
  resolveKnownFindPage,
  signupUrlForKnownFind,
} from './known-finds';

const CATALOG =
  'https://ca.apm.activecommunities.com/toronto/Activity_Search/gymnastics---beginner/205038?locale=en-US';
const DETAIL = 'https://anc.ca.apm.activecommunities.com/toronto/activity/search/detail/205038';

describe('known finds', () => {
  it('reads the provider item id off Hale’s catalog page and the parent detail page', () => {
    expect(providerItemIdFromUrl(CATALOG)).toBe('205038');
    expect(providerItemIdFromUrl(DETAIL)).toBe('205038');
  });

  it('rewrites a catalog page to the detail page signup already reads', () => {
    // Prod 2026-12-30 19:19 HST: the catalog host has no activity REST API.
    // ca.apm/.../rest/activity/detail/219213 returns 404; the same path on
    // anc.ca.apm returns Young Artist. The rewrite has to land on that host.
    expect(signupUrlForKnownFind(CATALOG)).toBe(DETAIL);
    expect(signupUrlForKnownFind(DETAIL)).toBe(DETAIL);
    expect(
      signupUrlForKnownFind(
        'https://ca.apm.activecommunities.com/toronto/activity/search/detail/205038',
      ),
    ).toBe(DETAIL);
  });

  it('keeps one row per provider item and prefers the detail page', () => {
    const finds = mergeKnownFinds([
      { title: 'Gymnastics - Beginner', url: CATALOG },
      { title: 'Gymnastics - Beginner', url: DETAIL },
    ]);
    expect(finds).toHaveLength(1);
    expect(finds[0]?.url).toBe(DETAIL);
    expect(finds[0]?.providerItemId).toBe('205038');
    expect(finds[0]?.ref).toBe(linkRef(DETAIL));
  });

  it('shows the model the ref and item id, never the page URL', () => {
    const finds = mergeKnownFinds([{ title: 'Gymnastics - Beginner', url: CATALOG }]);
    expect(knownFindsForModel(finds)).toEqual([
      { title: 'Gymnastics - Beginner', ref: linkRef(CATALOG), providerItemId: '205038' },
    ]);
    expect(JSON.stringify(knownFindsForModel(finds))).not.toContain('https://');
  });

  it('resolves a find ref or the provider item id to the held page', () => {
    const links = [{ url: CATALOG }];
    expect(resolveKnownFindPage(linkRef(CATALOG), links)).toBe(CATALOG);
    expect(resolveKnownFindPage(`[${linkRef(CATALOG)}]`, links)).toBe(CATALOG);
    expect(resolveKnownFindPage('205038', links)).toBe(CATALOG);
    expect(resolveKnownFindPage('link-ffffff', links)).toBeNull();
    expect(resolveKnownFindPage('999999', links)).toBeNull();
  });
});
