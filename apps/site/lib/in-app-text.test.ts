import { describe, expect, it, vi } from 'vitest';
import {
  TEXT_HALE_COPY_CONFIRM_MS,
  androidSmsIntentHref,
  armInAppCopy,
  metaInAppBrowser,
  textHalePlan,
} from './in-app-text';
import { intakePrefill } from './intake-prefill';
import { primaryTextTarget } from './primary-cta';
import { INTAKE_PREFILL, INTAKE_PREFILL_FR } from './text-entry';

/**
 * VIL-904. The homepage Text Hale door already builds an sms: link. Inside
 * Instagram and Facebook that link is swallowed, so the plan picks an Android
 * intent or a copy of the number. The number is an argument — these tests
 * never invent one.
 */

const NUMBER = '+16475551234';
const PATH = '/text';
const IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const ANDROID =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.6478.122 Mobile Safari/537.36';
const MAC =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const WINDOWS =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const IPHONE_IG = `${IPHONE} Instagram 330.0.0.0`;
const ANDROID_IG = `${ANDROID} Instagram 330.0.0.0`;
const IPHONE_FB =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/FBIOS;FBAV/460.0.0.32;FBDV/iPhone16,1;FBMD/iPhone;FBSN/iOS;FBSV/17.5;FBSS/3;FBID/phone;FBLC/en_US;FBOP/5]';
const ANDROID_FB = `${ANDROID} [FB_IAB/FB4A;FBAV/460.0.0.0;]`;

function plan(ua: string | null, extra: Partial<Parameters<typeof textHalePlan>[0]> = {}) {
  return textHalePlan({
    ua,
    smsNumber: NUMBER,
    prefill: INTAKE_PREFILL,
    source: null,
    textPath: PATH,
    ...extra,
  });
}

describe('meta in-app browsers', () => {
  it('names Instagram and the Facebook app, and not the crawler', () => {
    expect(metaInAppBrowser(IPHONE_IG)).toBe('instagram');
    expect(metaInAppBrowser(ANDROID_IG)).toBe('instagram');
    expect(metaInAppBrowser(IPHONE_FB)).toBe('facebook');
    expect(metaInAppBrowser(ANDROID_FB)).toBe('facebook');
    expect(metaInAppBrowser(IPHONE)).toBeNull();
    expect(metaInAppBrowser(ANDROID)).toBeNull();
    expect(metaInAppBrowser('facebookexternalhit/1.1')).toBeNull();
    expect(metaInAppBrowser(null)).toBeNull();
  });
});

describe('text Hale link building', () => {
  it('keeps a normal phone on the sms: form that OS reads', () => {
    expect(plan(IPHONE)).toEqual({
      href: `sms:${NUMBER}&body=Hey%20Hale%2C%20what%27s%20going%20on%3F`,
      composer: true,
      copyNumber: false,
    });
    expect(plan(ANDROID)).toEqual({
      href: `sms:${NUMBER}?body=Hey%20Hale%2C%20what%27s%20going%20on%3F`,
      composer: true,
      copyNumber: false,
    });
  });

  it('leaves desktop on the same door it has today', () => {
    expect(plan(MAC)).toEqual({
      href: primaryTextTarget({
        platform: 'desktop-mac',
        smsNumber: NUMBER,
        prefill: INTAKE_PREFILL,
        source: null,
        textPath: PATH,
      }).href,
      composer: true,
      copyNumber: false,
    });
    expect(plan(WINDOWS, { source: 'earlyon-richmondhill' }).href).toBe(
      '/text?s=earlyon-richmondhill',
    );
    expect(plan(WINDOWS).copyNumber).toBe(false);
  });

  it('encodes each locale’s composer line, including the locked Chinese hello', () => {
    const encoded = (locale: 'en' | 'fr' | 'zh') =>
      decodeURIComponent(
        plan(IPHONE, { prefill: intakePrefill(locale) }).href.split('body=')[1] ?? '',
      );
    expect(encoded('en')).toBe(INTAKE_PREFILL);
    expect(encoded('fr')).toBe(INTAKE_PREFILL_FR);
    expect(intakePrefill('zh')).toBe(INTAKE_PREFILL);
    expect(encoded('zh')).toBe(INTAKE_PREFILL);
  });

  it('builds an Android SMS intent with the prefilled body and the venue token', () => {
    const href = androidSmsIntentHref(NUMBER, "Salut Hale, qu'est-ce qui se passe? (via internal)");
    expect(href).toBe(
      `intent:${NUMBER}#Intent;scheme=smsto;action=android.intent.action.SENDTO;S.sms_body=Salut%20Hale%2C%20qu%27est-ce%20qui%20se%20passe%3F%20(via%20internal);end`,
    );
    expect(androidSmsIntentHref(NUMBER, null)).toBe(
      `intent:${NUMBER}#Intent;scheme=smsto;action=android.intent.action.SENDTO;end`,
    );
  });
});

describe('in-app fallback selection', () => {
  it('opens the Android SMS app from Instagram and Facebook, and copies if that is swallowed', () => {
    for (const ua of [ANDROID_IG, ANDROID_FB]) {
      expect(plan(ua, { source: 'internal' })).toEqual({
        href: androidSmsIntentHref(NUMBER, "Hey Hale, what's going on? (via internal)"),
        composer: true,
        copyNumber: true,
      });
    }
  });

  it('keeps the iOS sms: link and arms a copy, because those webviews block the scheme', () => {
    for (const ua of [IPHONE_IG, IPHONE_FB]) {
      const chosen = plan(ua, { prefill: INTAKE_PREFILL_FR });
      expect(chosen.composer).toBe(true);
      expect(chosen.copyNumber).toBe(true);
      expect(chosen.href).toBe(
        `sms:${NUMBER}&body=Salut%20Hale%2C%20qu%27est-ce%20qui%20se%20passe%3F`,
      );
    }
  });

  it('does not arm a copy when there is no number to text', () => {
    expect(plan(ANDROID_IG, { smsNumber: '' })).toEqual({
      href: PATH,
      composer: false,
      copyNumber: false,
    });
  });
});

describe('copy confirmation', () => {
  it('copies during the tap and confirms only if the page is still here', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const confirm = vi.fn();
    const later = vi.fn();
    armInAppCopy({
      plan: plan(IPHONE_IG),
      number: NUMBER,
      writeText,
      stillHere: () => true,
      confirm,
      later,
    });
    await Promise.resolve();
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith(NUMBER);
    expect(later).toHaveBeenCalledWith(expect.any(Function), TEXT_HALE_COPY_CONFIRM_MS);
    later.mock.calls[0]?.[0]();
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it('does not confirm when the composer took the page, or the copy was denied', async () => {
    const stayed = vi.fn();
    const later = vi.fn();
    armInAppCopy({
      plan: plan(ANDROID_IG),
      number: NUMBER,
      writeText: vi.fn().mockResolvedValue(undefined),
      stillHere: () => false,
      confirm: stayed,
      later,
    });
    await Promise.resolve();
    later.mock.calls[0]?.[0]();
    expect(stayed).not.toHaveBeenCalled();

    const denied = vi.fn();
    armInAppCopy({
      plan: plan(IPHONE_FB),
      number: NUMBER,
      writeText: vi.fn().mockRejectedValue(new Error('denied')),
      stillHere: () => true,
      confirm: denied,
      later: vi.fn(),
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(denied).not.toHaveBeenCalled();
  });

  it('does not copy on a normal browser', () => {
    const writeText = vi.fn();
    armInAppCopy({
      plan: plan(IPHONE),
      number: NUMBER,
      writeText,
      stillHere: () => true,
      confirm: vi.fn(),
      later: vi.fn(),
    });
    expect(writeText).not.toHaveBeenCalled();
  });
});
