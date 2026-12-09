import { describe, expect, it } from 'vitest';
import { isPreviewStandInSrc, liveFrameSrc, phoneLiveViewSrc } from '../live-frame';
import {
  calendarEventPath,
  heldUntilText,
  isPaymentHandoffPurpose,
  parentFacingText,
  parsePaymentHandoff,
  paySiteName,
  paymentPreviewFixture,
  paymentShareLine,
  paymentShareText,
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
    ).toEqual(
      expect.objectContaining({
        state: 'ready',
        program: 'Preschool swim',
        child: 'Ada',
        provider: 'Halton Hills',
        providerHost: 'haltonhills.perfectmind.com',
        price: '$98',
        calendarToken: null,
        level: null,
        holdEndsAt: null,
        options: null,
      }),
    );
  });

  it('reads the ticket fields and drops a blank option', () => {
    const view = parsePaymentHandoff({
      state: 'full',
      level: 'Level 3',
      holdSeconds: 600,
      options: [
        { title: 'Sunday', detail: '10:00' },
        { title: ' ', detail: 'nope' },
      ],
      calendar: { weekday: 'SAT', day: '10' },
    });
    expect(view?.level).toBe('Level 3');
    expect(view?.holdSeconds).toBe(600);
    expect(view?.options).toEqual([{ title: 'Sunday', detail: '10:00' }]);
    expect(view?.calendar).toEqual({
      weekday: 'SAT',
      day: '10',
      month: null,
      title: null,
      detail: null,
      repeats: null,
    });
  });

  it('reads the route contract: status, cents, and the calendar path', () => {
    expect(
      parsePaymentHandoff({
        purpose: 'payment',
        status: 'paid',
        program: 'Preschool Swim Sat 9:00',
        child: 'Ada',
        provider: 'register.example-rec.test',
        priceCents: 9800,
        currency: 'cad',
        holdExpiresAt: '2026-12-09T14:14:00.000Z',
        confirmationNumber: 'A-48213',
        amountCents: 1815,
        calendarUrl: 'https://villagehale.com/api/ics/event/preview',
        phoneViewport: false,
      }),
    ).toEqual(
      expect.objectContaining({
        state: 'paid',
        provider: 'register.example-rec.test',
        providerHost: 'register.example-rec.test',
        price: '$18.15',
        confirmation: 'A-48213',
        calendarToken: 'preview',
        holdEndsAt: '2026-12-09T14:14:00.000Z',
      }),
    );
    expect(parsePaymentHandoff({ status: 'ready', priceCents: 100, currency: null })?.price).toBe(
      null,
    );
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

describe('the static hold line', () => {
  it('keeps a preformatted clock and otherwise formats the end in the family zone', () => {
    const ready = paymentPreviewFixture('ready');
    if (!ready) throw new Error('ready');
    expect(heldUntilText({ ...ready, heldUntil: '9:14 AM' })).toBe('9:14 AM');
    expect(
      heldUntilText({
        ...ready,
        heldUntil: null,
        holdEndsAt: '2026-12-09T14:14:00.000Z',
        timeZone: 'America/Toronto',
      }),
    ).toBe('9:14 AM');
    expect(paySiteName('City of Toronto')).toBe('Toronto');
    expect(paySiteName('Halton Hills')).toBe('Halton Hills');
    expect(paySiteName(null)).toBeNull();
    expect(ready.child).toBe('Sam');
    expect(ready.price).toBe('$18.15');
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

describe('paymentShareLine', () => {
  const PORTAL = 'Sign in to Hale to see your family';

  it('joins the facts each state has and leaves a missing one out', () => {
    const line = (state: string) => {
      const view = paymentPreviewFixture(state);
      if (!view) throw new Error(state);
      return paymentShareLine(view);
    };
    expect(line('ready')).toBe('Swim Kids 3 · Sat 9:30 AM · $18.15 · Held until 9:14 AM');
    expect(line('paying')).toBe(line('ready'));
    expect(line('paid')).toBe('Swim Kids 3 · Sat 9:30 AM · $18.15 · A-48213');
    expect(line('expired')).toBe('Swim Kids 3 · Sat 9:30 AM · Hold ended · 9:12 AM');
    expect(line('full')).toBe('Swim Kids 3 · Saturday · Sat Jan 10, 9:30 AM · $18.15');
    expect(line('failed')).toBe('Swim Kids 3 · Sat 9:30 AM');
    for (const state of ['ready', 'paying', 'paid', 'expired', 'full', 'failed']) {
      expect(line(state)).not.toContain('Ada');
      expect(line(state)).not.toContain('{kid}');
      expect(line(state)).not.toContain(PORTAL);
    }
  });

  it('formats the hold in the handoff zone and skips a clock it cannot place', () => {
    const ready = paymentPreviewFixture('ready');
    if (!ready) throw new Error('ready');
    expect(
      paymentShareLine({
        ...ready,
        child: 'Ada',
        price: null,
        heldUntil: null,
        holdEndsAt: '2026-12-09T14:14:00.000Z',
        timeZone: 'America/Toronto',
      }),
    ).toBe('Swim Kids 3 · Sat 9:30 AM · Held until 9:14 AM');
    expect(
      paymentShareLine({
        ...ready,
        heldUntil: null,
        timeZone: null,
        holdEndsAt: '2026-12-09T14:14:00.000Z',
      }),
    ).toBe('Swim Kids 3 · Sat 9:30 AM · $18.15');
    const paid = paymentPreviewFixture('paid');
    if (!paid) throw new Error('paid');
    expect(paymentShareLine({ ...paid, when: null, confirmation: null })).toBe(
      'Swim Kids 3 · Sat Jan 10 9:30 AM · $18.15',
    );
    expect(
      paymentShareText({
        ...ready,
        program: null,
        when: null,
        price: null,
        heldUntil: null,
        holdEndsAt: null,
      }),
    ).toBe('efun.toronto.ca');
  });
});

describe('paymentPreviewFixture', () => {
  it('covers each state and puts the calendar token only on paid', () => {
    const ready = paymentPreviewFixture('ready');
    const paid = paymentPreviewFixture('paid');
    const full = paymentPreviewFixture('full');
    expect(ready?.price).toBe('$18.15');
    expect(ready?.child).toBe('Sam');
    expect(parentFacingText('{kid}')).toBeNull();
    expect(parentFacingText('Swim {kid} 3')).toBe('Swim 3');
    expect(
      parsePaymentHandoff({ state: 'ready', child: '{kid}', program: 'Swim Kids 3' })?.child,
    ).toBeNull();
    expect(ready?.calendarToken).toBeNull();
    expect(paid?.calendarToken).toBe('preview');
    expect(full?.price).toBe('$18.15');
    expect(full?.options).toHaveLength(2);
    expect(paymentPreviewFixture('nope')).toBeNull();
  });
});
