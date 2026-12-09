import { describe, expect, it } from 'vitest';
import { paymentRerunMode, rerunAllowed } from './flag';
import {
  nextMailDue,
  nextPaymentStatus,
  nudgeDue,
  statedHoldMinutes,
  statedMinutesLeft,
} from './machine';
import { factsFromPage, sameProviderSite } from './page-read';
import { phoneLiveViewUrl } from './viewport';

const NOW = new Date('2026-12-09T04:00:00.000Z');
const HOLD = new Date('2026-12-09T04:15:00.000Z');

describe('payment handoff state', () => {
  it('moves a reading onto the next status and leaves unknown alone', () => {
    expect(nextPaymentStatus('ready', 'paying', NOW, HOLD)).toBe('paying');
    expect(nextPaymentStatus('paying', 'paid', NOW, HOLD)).toBe('paid');
    expect(nextPaymentStatus('paying', 'declined', NOW, HOLD)).toBe('failed');
    expect(nextPaymentStatus('paying', 'sold_out', NOW, HOLD)).toBe('full');
    expect(nextPaymentStatus('paying', 'expired', NOW, HOLD)).toBe('expired');
    expect(nextPaymentStatus('paying', 'unknown', NOW, HOLD)).toBeNull();
    expect(nextPaymentStatus('paid', 'declined', NOW, HOLD)).toBeNull();
  });

  it('expires an open hold once the clock passes it', () => {
    const later = new Date(HOLD.getTime() + 1);
    expect(nextPaymentStatus('paying', 'paying', later, HOLD)).toBe('expired');
    expect(nextPaymentStatus('paying', 'paid', later, HOLD)).toBe('paid');
  });

  it('schedules mail at the start, three minutes and ten minutes', () => {
    expect(nextMailDue(NOW, 0)?.toISOString()).toBe(NOW.toISOString());
    expect(nextMailDue(NOW, 1)?.toISOString()).toBe('2026-12-09T04:03:00.000Z');
    expect(nextMailDue(NOW, 2)?.toISOString()).toBe('2026-12-09T04:10:00.000Z');
    expect(nextMailDue(NOW, 3)).toBeNull();
  });

  it('nudges only in the last three to five minutes, and only if the page is closed', () => {
    const hold = new Date(NOW.getTime() + 15 * 60_000);
    const open = {
      status: 'ready' as const,
      holdExpiresAt: hold,
      openedAt: null,
      nudgeSentAt: null,
    };
    expect(nudgeDue({ ...open, now: new Date(hold.getTime() - 6 * 60_000) })).toBe(false);
    expect(nudgeDue({ ...open, now: new Date(hold.getTime() - 5 * 60_000) })).toBe(true);
    expect(nudgeDue({ ...open, now: new Date(hold.getTime() - 4 * 60_000) })).toBe(true);
    expect(nudgeDue({ ...open, now: new Date(hold.getTime() - 3 * 60_000) })).toBe(true);
    expect(nudgeDue({ ...open, now: new Date(hold.getTime() - 2 * 60_000) })).toBe(false);
    expect(
      nudgeDue({
        ...open,
        openedAt: new Date(hold.getTime() - 4 * 60_000),
        now: new Date(hold.getTime() - 4 * 60_000),
      }),
    ).toBe(false);
    expect(nudgeDue({ ...open, now: new Date(NOW.getTime() + 3 * 60_000) })).toBe(false);
  });

  it('says whole minutes under ten, and five-minute steps from ten up', () => {
    const later = new Date(NOW.getTime() + 14 * 60_000 + 30_000);
    expect(statedHoldMinutes(NOW, later)).toBe(10);
    expect(statedHoldMinutes(NOW, new Date(NOW.getTime() + 15 * 60_000))).toBe(15);
    expect(statedHoldMinutes(NOW, new Date(NOW.getTime() + 11 * 60_000))).toBe(10);
    expect(statedHoldMinutes(NOW, new Date(NOW.getTime() + 10 * 60_000))).toBe(10);
    expect(statedHoldMinutes(NOW, new Date(NOW.getTime() + 9 * 60_000 + 59_000))).toBe(9);
    expect(statedHoldMinutes(NOW, new Date(NOW.getTime() + 4 * 60_000))).toBe(4);
    expect(statedHoldMinutes(NOW, new Date(NOW.getTime() + 30_000))).toBe(0);
    expect(statedMinutesLeft(NOW, new Date(NOW.getTime() + 4 * 60_000 + 30_000))).toBe(4);
  });
});

describe('payment rerun mode', () => {
  it('is engaged unless the value is exactly always or never', () => {
    expect(paymentRerunMode({})).toBe('engaged');
    expect(paymentRerunMode({ PAYMENT_RERUN_MODE: 'always' })).toBe('always');
    expect(paymentRerunMode({ PAYMENT_RERUN_MODE: 'never' })).toBe('never');
    expect(paymentRerunMode({ PAYMENT_RERUN_MODE: 'engaged' })).toBe('engaged');
    expect(paymentRerunMode({ PAYMENT_RERUN_MODE: 'always\n' })).toBe('engaged');
    expect(rerunAllowed('engaged', false)).toBe(false);
    expect(rerunAllowed('engaged', true)).toBe(true);
    expect(rerunAllowed('always', false)).toBe(true);
    expect(rerunAllowed('never', true)).toBe(false);
  });
});

describe('payment page facts', () => {
  it('keeps roles and names and drops field values', () => {
    const facts = factsFromPage({
      url: 'https://register.example-rec.test/cart/pay?token=secret',
      title: 'Pay',
      providerHost: 'register.example-rec.test',
      tree: {
        role: 'form',
        name: 'Payment',
        children: [
          { role: 'textbox', name: 'Card number', value: '4242424242424242' },
          { role: 'heading', name: 'Receipt', children: [{ role: 'StaticText', name: 'R-100' }] },
        ],
      },
    });
    expect(facts.path).toBe('/cart/pay');
    expect(facts.onProviderHost).toBe(true);
    expect(JSON.stringify(facts)).not.toContain('4242');
    expect(JSON.stringify(facts)).not.toContain('secret');
    expect(facts.nodes.find((node) => node.name === 'Card number')?.valuePresent).toBe(true);
    expect(sameProviderSite('mail.example-rec.test', 'register.example-rec.test')).toBe(true);
    expect(sameProviderSite('other.example.test', 'register.example-rec.test')).toBe(false);
  });
});

describe('phone live view', () => {
  const live = 'https://live.browser-use.com/s/fixture-live-view-token';

  it('leaves the pinned url unchanged until the flag is exact true', () => {
    expect(phoneLiveViewUrl(live, {})).toBe(live);
    expect(phoneLiveViewUrl(live, { BROWSER_USE_PHONE_VIEWPORT: 'true\n' })).toBe(live);
    expect(phoneLiveViewUrl(live, { BROWSER_USE_PHONE_VIEWPORT: 'true' })).toBe(
      `${live}?fit=1&ui=false`,
    );
    expect(
      phoneLiveViewUrl('https://evil.example.test/s/x', { BROWSER_USE_PHONE_VIEWPORT: 'true' }),
    ).toBe(null);
  });
});
