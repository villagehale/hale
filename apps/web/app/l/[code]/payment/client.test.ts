import { describe, expect, it } from 'vitest';
import { isPreviewStandInSrc, liveFrameSrc, phoneLiveViewSrc } from '../live-frame';
import {
  calendarEventPath,
  isPaymentHandoffPurpose,
  parsePaymentHandoff,
  paymentPreviewFixture,
} from './client';

const LIVE = 'https://live.browser-use.com/s/fixture-live-view-token';

describe('parsePaymentHandoff', () => {
  it('reads the handoff object and drops blank strings', () => {
    expect(
      parsePaymentHandoff({
        state: 'ready',
        program: 'Preschool swim',
        child: 'Ada',
        provider: 'Halton Hills',
        providerHost: 'haltonhills.perfectmind.com',
        price: '$98',
        calendarToken: '  ',
      }),
    ).toEqual({
      state: 'ready',
      program: 'Preschool swim',
      child: 'Ada',
      provider: 'Halton Hills',
      providerHost: 'haltonhills.perfectmind.com',
      price: '$98',
      calendarToken: null,
    });
  });

  it('rejects a body that is not a known state', () => {
    expect(parsePaymentHandoff(null)).toBeNull();
    expect(parsePaymentHandoff({ state: 'charging', price: '$98' })).toBeNull();
    expect(parsePaymentHandoff({ program: 'Preschool swim' })).toBeNull();
  });
});

describe('payment purpose', () => {
  it('is a payment kind or a takeover step named payment', () => {
    expect(isPaymentHandoffPurpose(null)).toBe(false);
    expect(isPaymentHandoffPurpose({ kind: 'payment' })).toBe(true);
    expect(isPaymentHandoffPurpose({ kind: 'takeover', takeover: 'payment' })).toBe(true);
    expect(isPaymentHandoffPurpose({ kind: 'takeover', takeover: 'sign_in' })).toBe(false);
    expect(isPaymentHandoffPurpose({ kind: 'login_ask' })).toBe(false);
  });
});

describe('calendarEventPath', () => {
  it('points at the existing event file and refuses a token that changes the path', () => {
    expect(calendarEventPath('preview')).toBe('/api/ics/event/preview');
    expect(calendarEventPath('abc_DEF-1')).toBe('/api/ics/event/abc_DEF-1');
    expect(calendarEventPath(null)).toBeNull();
    expect(calendarEventPath('a/b')).toBeNull();
    expect(calendarEventPath('a b')).toBeNull();
  });
});

describe('phone live view', () => {
  it('adds fit=1 and ui=false on an accepted live view and keeps the rest', () => {
    const src = phoneLiveViewSrc(`${LIVE}?foo=1`);
    expect(src).not.toBeNull();
    const url = new URL(src ?? '');
    expect(url.origin + url.pathname).toBe(
      'https://live.browser-use.com/s/fixture-live-view-token',
    );
    expect(url.searchParams.get('fit')).toBe('1');
    expect(url.searchParams.get('ui')).toBe('false');
    expect(url.searchParams.get('foo')).toBe('1');
  });

  it('refuses a look-alike host, plain http, and a preview path unless the caller opts in', () => {
    expect(phoneLiveViewSrc('https://live.browser-use.com.example.test/s/abc')).toBeNull();
    expect(phoneLiveViewSrc('http://live.browser-use.com/s/abc')).toBeNull();
    expect(liveFrameSrc(LIVE, false)).toBe(LIVE);
    expect(liveFrameSrc('/l/preview/stand-in?fit=1&ui=false', true)).toBeNull();
    expect(liveFrameSrc('/l/preview/stand-in?fit=1&ui=false', true, true)).toBe(
      '/l/preview/stand-in?fit=1&ui=false',
    );
    expect(isPreviewStandInSrc('https://evil.example/l/preview/stand-in')).toBe(false);
    expect(isPreviewStandInSrc('//evil.example/l/preview/stand-in')).toBe(false);
  });
});

describe('paymentPreviewFixture', () => {
  it('covers each state and puts the calendar token only on paid', () => {
    const ready = paymentPreviewFixture('ready');
    const paid = paymentPreviewFixture('paid');
    const full = paymentPreviewFixture('full');
    expect(ready?.price).toBe('$98');
    expect(ready?.calendarToken).toBeNull();
    expect(paid?.calendarToken).toBe('preview');
    expect(full?.price).toBeNull();
    expect(paymentPreviewFixture('nope')).toBeNull();
  });
});
