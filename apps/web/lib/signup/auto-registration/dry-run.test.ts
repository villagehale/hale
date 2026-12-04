import { describe, expect, it, vi } from 'vitest';

import type { AddressClassifier } from './address';
import {
  type DryControl,
  type DryDriver,
  type DrySnapshot,
  assertActionAllowed,
  isFinalSubmitOrPay,
  refusedSecretArg,
  runDryRun,
} from './dry-run';
import { renderReport } from './report';
import type { ParentAddress } from './types';

const PROFILE: ParentAddress = {
  country: 'US',
  region: 'Colorado',
  city: 'Sample',
  postalCode: '80202',
};

const CANADA: ParentAddress = {
  country: 'CA',
  region: 'Ontario',
  city: 'Sample',
  postalCode: 'A1A1A1',
};

function control(over: Partial<DryControl>): DryControl {
  return {
    id: 'c',
    name: 'Child name',
    role: 'textbox',
    inputType: 'text',
    required: true,
    empty: false,
    visible: true,
    value: 'Ada',
    options: [],
    ...over,
  };
}

function page(controls: DryControl[], over: Partial<DrySnapshot> = {}): DrySnapshot {
  return {
    url: 'https://ca.apm.activecommunities.com/class',
    html: '<html><body>Saturday swim $40 2026-09-01</body></html>',
    controls,
    loginWall: false,
    ...over,
  };
}

function driver(
  snapshot: DrySnapshot,
  cart: 'released' | 'not_offered' | 'failed' = 'not_offered',
) {
  const performed: { kind: string; controlId?: string; text?: string }[] = [];
  let closed = false;
  const impl: DryDriver = {
    snapshot: async () => snapshot,
    perform: async (action) => {
      performed.push(action);
      const target = snapshot.controls.find((item) => item.id === action.controlId);
      if (target && (action.kind === 'type' || action.kind === 'select')) {
        target.empty = false;
        target.value = action.text;
      }
    },
    releaseCart: async () => cart,
    close: async () => {
      closed = true;
    },
  };
  return { driver: impl, performed, closed: () => closed };
}

/** The labels a model read would return. The test supplies them; the runner still enforces the fit. */
const labelAddress: AddressClassifier = async (controls) =>
  controls.map((item) => ({
    id: item.id,
    kind:
      item.name === 'Country'
        ? 'country'
        : item.name === 'State'
          ? 'region'
          : item.name === 'City'
            ? 'locality'
            : item.name === 'Street address'
              ? 'street'
              : 'other',
  }));

const pay = control({
  id: 'pay',
  name: 'Pay now',
  role: 'button',
  inputType: 'submit',
  required: false,
  empty: false,
  value: '',
});

describe('the hard stop', () => {
  it('does not click pay, submit, or a pay link, and does click nothing named submit waiver', () => {
    expect(isFinalSubmitOrPay(pay)).toBe(true);
    expect(
      isFinalSubmitOrPay(control({ name: 'Submit', role: 'button', inputType: 'submit' })),
    ).toBe(true);
    expect(isFinalSubmitOrPay(control({ name: 'Pay now', role: 'link', inputType: '' }))).toBe(
      true,
    );
    expect(isFinalSubmitOrPay(control({ name: 'Register', role: 'link', inputType: '' }))).toBe(
      false,
    );
    expect(
      isFinalSubmitOrPay(control({ name: 'Submit waiver', role: 'button', inputType: 'submit' })),
    ).toBe(false);
    expect(isFinalSubmitOrPay(control({ name: 'Next', role: 'button', inputType: 'submit' }))).toBe(
      false,
    );
  });

  it('stops before pay without performing the click', async () => {
    const snapshot = page([control({ id: 'name' }), pay]);
    const open = driver(snapshot, 'released');
    const proposer = vi.fn(async () => ({ kind: 'click' as const, controlId: 'pay' }));
    const result = await runDryRun(
      {
        url: snapshot.url,
        town: 'us-town-a',
        country: 'US',
        kind: 'real_site',
        profile: PROFILE,
        transport: 'memory',
      },
      { open: async () => open.driver, proposer, env: {} },
    );
    expect(result.passed).toBe(true);
    expect(result.reason).toBe('stopped_before_submit');
    expect(result.platform).toBe('activenet');
    expect(result.cart).toBe('released');
    expect(open.performed).toEqual([]);
    expect(proposer).not.toHaveBeenCalled();
    expect(open.closed()).toBe(true);
  });

  it('refuses pay when required fields are still empty', async () => {
    const snapshot = page([control({ id: 'name', empty: true, value: '' }), pay]);
    const open = driver(snapshot);
    const result = await runDryRun(
      {
        url: snapshot.url,
        town: 'us-town-a',
        country: 'US',
        kind: 'real_site',
        profile: PROFILE,
        transport: 'memory',
      },
      {
        open: async () => open.driver,
        proposer: async () => ({ kind: 'click', controlId: 'pay' }),
        env: {},
      },
    );
    expect(result.passed).toBe(false);
    expect(result.reason).toBe('payment_first');
    expect(open.performed).toEqual([]);
  });

  it('never types a secret or a card', async () => {
    const snapshot = page([
      control({ id: 'secret', name: 'Password', inputType: 'password', empty: true, value: '' }),
    ]);
    const open = driver(snapshot);
    const result = await runDryRun(
      {
        url: snapshot.url,
        town: 'us-town-a',
        country: 'US',
        kind: 'real_site',
        profile: PROFILE,
        transport: 'memory',
      },
      {
        open: async () => open.driver,
        proposer: async () => ({ kind: 'type', controlId: 'secret', text: 'hunter2' }),
        env: {},
      },
    );
    expect(result.reason).toBe('secret');
    expect(open.performed).toEqual([]);
    const notes = control({ id: 'notes', name: 'Note', required: false, empty: true, value: '' });
    const gate = assertActionAllowed(
      { kind: 'type', controlId: 'notes', text: '4111111111111111' },
      { controls: [notes], addressFit: 'absent', kinds: new Map() },
      PROFILE,
      'real_site',
    );
    expect(gate).toEqual({ ok: false, reason: 'secret' });
  });
});

describe('the address step', () => {
  it('stops and hands off the exact url when the country and state do not fit', async () => {
    const snapshot = page([
      control({
        id: 'country',
        name: 'Country',
        role: 'select',
        empty: true,
        value: '',
        options: ['United States'],
      }),
      control({
        id: 'state',
        name: 'State',
        role: 'select',
        empty: true,
        value: '',
        options: ['Colorado'],
      }),
    ]);
    const open = driver(snapshot);
    const result = await runDryRun(
      {
        url: snapshot.url,
        town: 'us-town-a',
        country: 'US',
        kind: 'real_site',
        profile: CANADA,
        transport: 'memory',
      },
      {
        open: async () => open.driver,
        proposer: async () => ({ kind: 'type', controlId: 'state', text: 'Ontario' }),
        classifyAddress: labelAddress,
        env: {},
      },
    );
    expect(result.passed).toBe(false);
    expect(result.reason).toBe('address_mismatch');
    expect(result.handoffUrl).toBe(snapshot.url);
    expect(open.performed).toEqual([]);
  });

  it('types only the profile address, and never a street', async () => {
    const snapshot = page([
      control({
        id: 'city',
        name: 'City',
        empty: true,
        value: '',
        required: true,
      }),
      control({
        id: 'street',
        name: 'Street address',
        empty: true,
        value: '',
        required: false,
      }),
    ]);
    const open = driver(snapshot);
    const result = await runDryRun(
      {
        url: snapshot.url,
        town: 'us-town-a',
        country: 'US',
        kind: 'fake_portal',
        profile: PROFILE,
        transport: 'memory',
      },
      {
        open: async () => open.driver,
        proposer: async () => ({ kind: 'type', controlId: 'street', text: '123 Main Street' }),
        classifyAddress: labelAddress,
        env: {},
      },
    );
    expect(open.performed.map((action) => action.text)).toEqual(['Sample']);
    expect(result.reason).toBe('address_handoff');
    expect(result.handoffUrl).toBe(snapshot.url);
  });

  it('hands off a required street instead of inventing one', async () => {
    const snapshot = page([
      control({ id: 'street', name: 'Street address', empty: true, value: '', required: true }),
      pay,
    ]);
    const open = driver(snapshot);
    const result = await runDryRun(
      {
        url: snapshot.url,
        town: 'us-town-a',
        country: 'US',
        kind: 'real_site',
        profile: PROFILE,
        transport: 'memory',
      },
      {
        open: async () => open.driver,
        proposer: async () => ({ kind: 'click', controlId: 'pay' }),
        classifyAddress: labelAddress,
        env: {},
      },
    );
    expect(result.reason).toBe('address_handoff');
    expect(open.performed).toEqual([]);
  });
});

describe('guest browse and the live guard', () => {
  it('confirms detection, price and dates at the login wall and does not go past it', async () => {
    const snapshot = page(
      [control({ id: 'login', name: 'Sign in', role: 'button', required: false })],
      {
        loginWall: true,
        url: 'https://program.example.com/class',
        html: '<html><body>civicrec $40 2026-09-01</body></html>',
      },
    );
    const open = driver(snapshot);
    const result = await runDryRun(
      {
        url: snapshot.url,
        town: 'us-town-a',
        country: 'US',
        kind: 'guest_browse',
        profile: PROFILE,
        expect: { priceCents: 4000, dates: ['2026-09-01'] },
        transport: 'memory',
      },
      {
        open: async () => open.driver,
        proposer: async () => ({ kind: 'click', controlId: 'login' }),
        env: {},
      },
    );
    expect(result.passed).toBe(true);
    expect(result.reason).toBe('guest_confirmed');
    expect(result.platform).toBe('civicrec');
    expect(open.performed).toEqual([]);
  });

  it('does not open a live browser from CI or without the arm', async () => {
    const open = vi.fn();
    const input = {
      url: 'https://town.example.com/r',
      town: 'us-town-a',
      country: 'US' as const,
      kind: 'real_site' as const,
      profile: PROFILE,
      transport: 'live' as const,
    };
    const deps = {
      open,
      proposer: async () => ({ kind: 'stop' as const, reason: 'stopped_early' }),
      env: { CI: 'true' },
    };
    expect((await runDryRun(input, deps)).reason).toBe('live_ci');
    expect((await runDryRun(input, { ...deps, env: {} })).reason).toBe('live_not_armed');
    expect(
      (
        await runDryRun(
          { ...input, kind: 'fake_portal', url: 'https://town.example.com/r' },
          { ...deps, env: { AUTO_REGISTRATION_DRY_RUN_LIVE: '1' } },
        )
      ).reason,
    ).toBe('fake_portal_host');
    expect(open).not.toHaveBeenCalled();
  });
});

describe('report', () => {
  it('redacts card-shaped digits and does not store a password', () => {
    const { markdown, reports } = renderReport(
      [
        {
          platform: 'activenet',
          town: 'us-town-a',
          country: 'US',
          kind: 'real_site',
          passed: false,
          reason: 'secret 4111111111111111',
          handoffUrl: null,
          cart: 'not_offered',
        },
      ],
      new Set(['us-town-a']),
    );
    expect(markdown).not.toContain('4111');
    expect(JSON.stringify(reports)).not.toContain('4111');
    expect(JSON.stringify(reports)).not.toContain('password');
    expect(reports[0]?.results[0]?.reason).toBe('secret [redacted]');
  });
});

describe('command line', () => {
  it('refuses a secret flag without reading its value', () => {
    expect(refusedSecretArg(['--url', 'https://example.com', '--password=hunter2'])).toBe(true);
    expect(refusedSecretArg(['--street', '123 Main'])).toBe(true);
    expect(refusedSecretArg(['--url', 'https://example.com', '--town', 'town-a'])).toBe(false);
  });
});
