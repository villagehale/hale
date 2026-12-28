import { describe, expect, it } from 'vitest';

import { addressFieldsFrom, addressFit, matchesCountry, readPageControls } from './address';
import { platformMeetsBar } from './bar';
import { autoRegistrationEnabled, autoRegistrationEngineInput, usRealTownSet } from './flag';
import { decideRegistrationLane, prepareWalkthrough } from './lane';
import { detectPlatform } from './platforms';
import { parentCountryCode } from './profile';
import type { DryRunRecord, ParentAddress } from './types';

const JACKRABBIT_STATE = `<select id="State" name="State">
  <option></option>
  <option value="AB">Alberta</option>
  <option value="BC">British Columbia</option>
  <option value="MB">Manitoba</option>
  <option value="NB">New Brunswick</option>
  <option value="NL">Newfoundland and Labrador</option>
  <option value="NS">Nova Scotia</option>
  <option value="NT">Northwest Territories</option>
  <option value="NU">Nunavut</option>
  <option selected value="ON">Ontario</option>
  <option value="PE">Prince Edward Island</option>
  <option value="QC">Quebec</option>
  <option value="SK">Saskatchewan</option>
  <option value="YT">Yukon</option>
</select>`;

const EMPTY: ParentAddress = { country: null, region: null, city: null, postalCode: null };
const CA: ParentAddress = {
  country: 'CA',
  region: 'Ontario',
  city: 'Sample',
  postalCode: 'A1A1A1',
};

function fetched(body: string) {
  return async () => ({ outcome: 'fetched' as const, body: Buffer.from(body) });
}

describe('platform detection', () => {
  it('reads the host, and does not treat active.com as ActiveNet', () => {
    expect(detectPlatform('https://ca.apm.activecommunities.com/x', '<html></html>')).toBe(
      'activenet',
    );
    expect(detectPlatform('https://www.activenet.com/x', '')).toBe('activenet');
    expect(detectPlatform('https://www.active.com/x', '<html>programs</html>')).toBe('other');
    expect(detectPlatform('https://town.perfectmind.com/x', '<html></html>')).toBe('perfectmind');
    expect(detectPlatform('https://town.civicrec.com/x', '<html></html>')).toBe('civicrec');
    expect(detectPlatform('https://town.recdesk.com/x', '<html></html>')).toBe('recdesk');
    expect(detectPlatform('https://town.amilia.com/x', '<html></html>')).toBe('amilia');
    expect(detectPlatform('https://club.sportsplus.app/x', '<html></html>')).toBe('sportsplus');
  });

  it('lets one page signal win over a different host, and disagrees as unknown', () => {
    const page = '<html><title>PerfectMind</title><body>welcome</body></html>';
    expect(detectPlatform('https://town.example.com/x', page)).toBe('perfectmind');
    const clash = '<html><title>PerfectMind and Amilia</title></html>';
    expect(detectPlatform('https://town.amilia.com/x', clash)).toBe('unknown');
  });

  it('uses a single body token, and civicrec only when the page says so', () => {
    expect(
      detectPlatform('https://rec1.com/x', '<html><body>powered by civicrec</body></html>'),
    ).toBe('civicrec');
    expect(detectPlatform('https://rec1.com/x', '<html><body>register</body></html>')).toBe(
      'other',
    );
    expect(detectPlatform('https://town.example.com/x', null)).toBe('unknown');
  });
});

describe('address fit', () => {
  it('matches the profile country and region, and stops when the controls cannot', () => {
    expect(matchesCountry('United States', 'US')).toBe(true);
    expect(matchesCountry('Canada', 'CA')).toBe(true);
    const controls = readPageControls(
      '<select name="country"><option>United States</option></select><select name="state"><option>Colorado</option></select>',
    );
    const usOnly = addressFieldsFrom(controls, [
      { id: controls[0]?.id ?? '', kind: 'country' },
      { id: controls[1]?.id ?? '', kind: 'region' },
    ]).fields;
    expect(addressFit(usOnly, CA)).toBe('mismatch');
    expect(
      addressFit(usOnly, { country: 'US', region: 'Colorado', city: null, postalCode: null }),
    ).toBe('ok');
    expect(addressFit(usOnly, { ...CA, country: 'US', region: 'Ontario' })).toBe('mismatch');
    expect(
      addressFit(
        { countryOptions: [], countryValue: null, regionOptions: [], regionValue: null },
        CA,
      ),
    ).toBe('absent');
    expect(addressFit(usOnly, EMPTY)).toBe('incomplete');
  });

  it('matches a preselected province whose value is the stored region', () => {
    const controls = readPageControls(JACKRABBIT_STATE);
    const fields = addressFieldsFrom(
      controls,
      controls.map((control) => ({ id: control.id, kind: 'region' as const })),
    ).fields;
    expect(fields.regionValue).toBe('Ontario');
    expect(fields.regionOptionValue).toBe('ON');
    expect(fields.regionOptions).toContain('ON');
    expect(
      addressFit(fields, { country: 'CA', region: 'ON', city: 'Toronto', postalCode: 'M5V2T6' }),
    ).toBe('ok');
  });

  it('still mismatches a different province, and does not guess a name the page left unlabeled', () => {
    const offeredControls = readPageControls(JACKRABBIT_STATE);
    const offered = addressFieldsFrom(
      offeredControls,
      offeredControls.map((control) => ({ id: control.id, kind: 'region' as const })),
    ).fields;
    expect(
      addressFit(offered, { country: 'CA', region: 'QC', city: 'Montreal', postalCode: 'H2X1Y4' }),
    ).toBe('mismatch');
    const unlabeledControls = readPageControls(
      '<select name="State"><option selected>Ontario</option></select>',
    );
    const unlabeled = addressFieldsFrom(
      unlabeledControls,
      unlabeledControls.map((control) => ({ id: control.id, kind: 'region' as const })),
    ).fields;
    expect(
      addressFit(unlabeled, { country: 'CA', region: 'ON', city: 'Toronto', postalCode: 'M5V2T6' }),
    ).toBe('mismatch');
  });

  it('sees a required street, which the profile cannot fill', () => {
    const street = readPageControls('<input name="street" required>');
    const email = readPageControls('<input name="email" required>');
    expect(
      addressFieldsFrom(street, [{ id: street[0]?.id ?? '', kind: 'street' }]).streetRequired,
    ).toBe(true);
    expect(
      addressFieldsFrom(email, [{ id: email[0]?.id ?? '', kind: 'other' }]).streetRequired,
    ).toBe(false);
  });
});

describe('the enable bar', () => {
  const us = new Set(['us-town-a']);

  function row(over: Partial<DryRunRecord> = {}): DryRunRecord {
    return {
      platform: 'activenet',
      town: 'us-town-a',
      country: 'US',
      kind: 'real_site',
      passed: true,
      reason: 'stopped_before_submit',
      handoffUrl: null,
      cart: 'not_offered',
      ...over,
    };
  }

  it('needs 90% of 10 runs, 2 towns, and one real US town from config', () => {
    const passing = [
      ...Array.from({ length: 5 }, () => row()),
      ...Array.from({ length: 5 }, () =>
        row({ town: 'town-b', kind: 'guest_browse', reason: 'guest_confirmed' }),
      ),
    ];
    expect(platformMeetsBar(passing, us)).toEqual({ meets: true, blocker: null });
    expect(platformMeetsBar(passing.slice(0, 9), us).blocker).toBe('too_few_runs');
    expect(
      platformMeetsBar(
        passing.map((item, i) => (i < 2 ? { ...item, passed: false } : item)),
        us,
      ).blocker,
    ).toBe('pass_rate');
    expect(
      platformMeetsBar(
        Array.from({ length: 10 }, () => row()),
        us,
      ).blocker,
    ).toBe('too_few_towns');
    const guests = Array.from({ length: 10 }, (_, i) =>
      row({ kind: 'guest_browse', town: i < 5 ? 'us-town-a' : 'town-b' }),
    );
    expect(platformMeetsBar(guests, us).blocker).toBe('real_us_town_missing');
    expect(platformMeetsBar(passing, new Set()).blocker).toBe('us_towns_unconfigured');
    const canada = passing.map((item) =>
      item.kind === 'real_site' ? { ...item, country: 'CA' as const } : item,
    );
    expect(platformMeetsBar(canada, us).blocker).toBe('real_us_town_missing');
    expect(platformMeetsBar(passing, new Set(['US-Town-A']))).toEqual({
      meets: true,
      blocker: null,
    });
  });

  it('counts a fake-portal run as extra coverage, not as the real US town', () => {
    const runs = [
      ...Array.from({ length: 5 }, () => row({ kind: 'fake_portal' })),
      ...Array.from({ length: 5 }, () => row({ town: 'town-b', kind: 'fake_portal' })),
    ];
    expect(platformMeetsBar(runs, us).blocker).toBe('real_us_town_missing');
  });
});

describe('flags', () => {
  const on = { AUTO_REGISTRATION_ENABLED: 'true' };

  it('stays off unless the value is exact true, with no platform list', () => {
    expect(autoRegistrationEnabled({})).toBe(false);
    expect(autoRegistrationEnabled({ AUTO_REGISTRATION_ENABLED: 'true\n' })).toBe(false);
    expect(autoRegistrationEnabled(on)).toBe(true);
    expect(usRealTownSet({})).toEqual(new Set());
    expect(usRealTownSet({ AUTO_REGISTRATION_US_TOWNS: 'Town A, Town B' })).toEqual(
      new Set(['town a', 'town b']),
    );
  });

  it('keeps a stored login, turns payment off, and creates an account only when there is no login', () => {
    const existing = { credentials: { password: 'no' }, paymentEnabled: true, accountCreate: true };
    expect(autoRegistrationEngineInput(false, existing)).toBe(existing);
    expect(autoRegistrationEngineInput(true, existing)).toEqual({
      credentials: existing.credentials,
      paymentEnabled: false,
      accountCreate: false,
    });
    expect(
      autoRegistrationEngineInput(true, {
        credentials: null,
        paymentEnabled: true,
        accountCreate: true,
      }),
    ).toEqual({ credentials: null, paymentEnabled: false, accountCreate: true });
    expect(autoRegistrationEngineInput(true, { ...existing, creatingAccount: true })).toEqual({
      credentials: existing.credentials,
      paymentEnabled: false,
      accountCreate: true,
    });
  });
});

describe('the lane', () => {
  const env = { AUTO_REGISTRATION_ENABLED: 'true' };

  it('does not fetch while the lane is dark', async () => {
    let called = false;
    const fetchPage = async () => {
      called = true;
      return { outcome: 'fetched' as const, body: Buffer.from('<html></html>') };
    };
    expect(
      await decideRegistrationLane({
        env: {},
        url: 'https://town.example.com/r',
        profile: CA,
        fetchPage,
      }),
    ).toEqual({ kind: 'current' });
    expect(called).toBe(false);
  });

  it('fills a named platform, an unlisted one, and an unknown host', async () => {
    const html = '<html><title>Swim</title><button>Choose a class</button></html>';
    const auto = await decideRegistrationLane({
      env,
      url: 'https://ca.apm.activecommunities.com/r',
      profile: CA,
      fetchPage: fetched(html),
    });
    expect(auto).toMatchObject({ kind: 'auto', platform: 'activenet' });

    const other = await decideRegistrationLane({
      env,
      url: 'https://town.perfectmind.com/r',
      profile: CA,
      fetchPage: fetched('<html></html>'),
    });
    expect(other).toMatchObject({ kind: 'auto', platform: 'perfectmind' });

    const unknown = await decideRegistrationLane({
      env,
      url: 'https://classes.example-rec.test/r',
      profile: CA,
      fetchPage: fetched('<html><title>Swim</title></html>'),
    });
    expect(unknown).toMatchObject({ kind: 'auto', platform: 'other' });

    const clash = await decideRegistrationLane({
      env,
      url: 'https://town.amilia.com/r',
      profile: CA,
      fetchPage: fetched('<html><title>PerfectMind and Amilia</title></html>'),
    });
    expect(clash).toMatchObject({ kind: 'auto', platform: 'unknown' });

    const street = await decideRegistrationLane({
      env,
      url: 'https://classes.example-rec.test/street',
      profile: CA,
      classify: async (found) =>
        found.map((control) => ({ id: control.id, kind: 'street' as const })),
      fetchPage: fetched('<input name="street" required>'),
    });
    expect(street).toMatchObject({ kind: 'auto', platform: 'other', streetRequired: true });

    const address = await decideRegistrationLane({
      env,
      url: 'https://start.example.com/r',
      profile: CA,
      classify: async (found) => found.map((control) => ({ id: control.id, kind: 'country' })),
      fetchPage: async (url) =>
        url.includes('start.example.com')
          ? { outcome: 'redirected', location: 'https://ca.apm.activecommunities.com/class' }
          : {
              outcome: 'fetched',
              body: Buffer.from('<select name="country"><option>United States</option></select>'),
            },
    });
    expect(address.kind).toBe('walkthrough');
    if (address.kind === 'walkthrough') {
      expect(address.url).toBe('https://ca.apm.activecommunities.com/class');
      expect(address.handoff).toBe('address');
    }
  });

  it('sends nothing when the page was not read', async () => {
    const lane = await decideRegistrationLane({
      env,
      url: 'https://town.example.com/r',
      profile: CA,
      fetchPage: async () => ({ outcome: 'failed', reason: 'network_error' }),
    });
    expect(lane).toEqual({ kind: 'unread', reason: 'network_error' });
    const prepared = await prepareWalkthrough({
      lane,
      facts: {
        language: 'en',
        childFirstName: 'Ada',
        sessionLabel: null,
        handoff: 'link_follows',
        untrusted_steps: [],
      },
      write: async () => ['should not be asked'],
    });
    expect(prepared).toEqual({ action: 'unread' });
  });

  it('inserts the exact url after the first bubble and drops a draft that already has one', async () => {
    const lane = {
      kind: 'walkthrough' as const,
      platform: 'other' as const,
      url: 'https://town.example.com/class',
      handoff: 'link_follows' as const,
      steps: [],
    };
    const facts = {
      language: 'en',
      childFirstName: null,
      sessionLabel: null,
      handoff: 'link_follows' as const,
      untrusted_steps: [],
    };
    const ready = await prepareWalkthrough({
      lane,
      facts,
      write: async () => ['The link follows.', 'Then choose the class.'],
    });
    expect(ready).toEqual({
      action: 'ready',
      replies: ['The link follows.', 'https://town.example.com/class', 'Then choose the class.'],
    });
    const linked = await prepareWalkthrough({
      lane,
      facts,
      write: async () => ['Go to https://town.example.com/class'],
    });
    expect(linked).toEqual({ action: 'unwritten' });
  });
});

describe('parent country', () => {
  it('accepts only US and CA', () => {
    expect(parentCountryCode('us')).toBe('US');
    expect(parentCountryCode('CA')).toBe('CA');
    expect(parentCountryCode('United States')).toBeNull();
    expect(parentCountryCode(null)).toBeNull();
  });
});
