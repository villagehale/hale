import { checkoutEventId } from '@hale/types';
import { describe, expect, it, vi } from 'vitest';
import {
  type MetaPurchaseEvent,
  fireMetaPurchaseConversion,
  metaPurchaseStorageKey,
} from './meta-purchase.js';

const EVENT: MetaPurchaseEvent = {
  pixelId: '1460101092968766',
  value: 79,
  currency: 'CAD',
  transactionId: 'cs_test_1',
};

function memoryStorage(seed: Record<string, string> = {}): Storage {
  const data = { ...seed };
  return {
    getItem: (key: string) => data[key] ?? null,
    setItem: (key: string, value: string) => {
      data[key] = value;
    },
    removeItem: (key: string) => {
      delete data[key];
    },
    clear: () => {
      for (const key of Object.keys(data)) delete data[key];
    },
    key: () => null,
    get length() {
      return Object.keys(data).length;
    },
  } as Storage;
}

describe('fireMetaPurchaseConversion', () => {
  it('fires fbq Purchase once per Checkout Session, with its one-way hash as eventID', () => {
    const fbq = vi.fn();
    const storage = memoryStorage();
    expect(fireMetaPurchaseConversion(EVENT, fbq, storage)).toBe('fired');
    expect(fbq).toHaveBeenCalledWith(
      'track',
      'Purchase',
      { value: 79, currency: 'CAD' },
      { eventID: checkoutEventId('cs_test_1') },
    );
    expect(JSON.stringify(fbq.mock.calls)).not.toContain('cs_');
    expect(metaPurchaseStorageKey('cs_test_1')).not.toContain('cs_');
    expect(storage.getItem(metaPurchaseStorageKey('cs_test_1'))).toBe('1');
    expect(fireMetaPurchaseConversion(EVENT, fbq, storage)).toBe('already_fired');
    expect(fbq).toHaveBeenCalledTimes(1);
  });

  it('sends USD with the same eventID and does not fire that session twice', () => {
    const fbq = vi.fn();
    const storage = memoryStorage();
    const event = { ...EVENT, currency: 'USD', value: 39, transactionId: 'cs_test_usd' };
    expect(fireMetaPurchaseConversion(event, fbq, storage)).toBe('fired');
    expect(fbq).toHaveBeenCalledWith(
      'track',
      'Purchase',
      { value: 39, currency: 'USD' },
      { eventID: checkoutEventId('cs_test_usd') },
    );
    expect(fireMetaPurchaseConversion(event, fbq, storage)).toBe('already_fired');
    expect(fbq).toHaveBeenCalledTimes(1);
  });

  it('does not fire without fbq', () => {
    const storage = memoryStorage();
    expect(fireMetaPurchaseConversion(EVENT, undefined, storage)).toBe('missing_fbq');
    expect(storage.getItem(metaPurchaseStorageKey('cs_test_1'))).toBeNull();
  });
});
