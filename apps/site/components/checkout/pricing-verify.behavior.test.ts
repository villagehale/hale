// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PricingCheckoutVerify, type PricingVerifyCopy } from './pricing-verify';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const REF = '0123456789abcdef0123456789abcdef';
const PHONE = '+14165550100';

const copy = new Proxy({} as PricingVerifyCopy, { get: (_target, key) => `[${String(key)}]` });

let posts: Array<{ path: string; body: Record<string, unknown> }>;
let answer: Record<string, unknown>;

beforeEach(() => {
  posts = [];
  answer = { status: 'sent', direct: true, bound: false, phone: null };
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    posts.push({ path, body: JSON.parse(String(init.body)) });
    return Response.json(answer);
  });
});

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

async function mount(initialPhone: string | null, initialStatus: string) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  await act(async () =>
    createRoot(container).render(
      createElement(PricingCheckoutVerify, {
        checkoutRef: REF,
        initialPhone,
        initialStatus,
        tier: 'plus',
        locale: 'en',
        smsNumber: '',
        prefill: '',
        refundEmail: 'help@example.test',
        copy,
      }),
    ),
  );
  const field = (id: string) => container.querySelector<HTMLInputElement>(`#${id}`);
  return {
    container,
    code: () => field('pricing-code'),
    async type(id: string, value: string) {
      const input = field(id);
      if (!input) throw new Error(`${id} is not on the page`);
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      await act(async () => {
        set?.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    },
    async press(label: string) {
      const button = [...container.querySelectorAll('button')].find((node) =>
        node.textContent?.includes(label),
      );
      if (!button) throw new Error(`${label} is not on the page`);
      await act(async () => {
        button.click();
      });
    },
  };
}

describe('a buyer in a browser without the proof', () => {
  it('types the number, gets the code field, and confirms with both', async () => {
    const form = await mount(null, 'needs_phone');
    expect(form.code()).toBeNull();
    expect(form.container.textContent).not.toContain('[notSent]');
    await form.type('pricing-phone', PHONE);
    await form.press('[saveNumber]');
    expect(posts).toEqual([
      { path: '/api/checkout/code', body: { checkoutRef: REF, resend: false, phone: PHONE } },
    ]);
    expect(form.container.textContent).toContain('[codeSent]');

    await form.type('pricing-code', '123456');
    answer = { status: 'verified' };
    await form.press('[confirm]');
    expect(posts.at(-1)).toEqual({
      path: '/api/checkout/verify',
      body: { checkoutRef: REF, code: '123456', phone: PHONE },
    });
    expect(form.container.textContent).toContain('[sayHi]');
  });

  it('can ask again for the code to the number it typed', async () => {
    const form = await mount(null, 'needs_phone');
    await form.type('pricing-phone', PHONE);
    await form.press('[saveNumber]');
    await form.press('[resend]');
    expect(posts.at(-1)?.body).toEqual({ checkoutRef: REF, resend: true, phone: PHONE });
  });

  it('says only that no code went out when the number is not the one Stripe has', async () => {
    const form = await mount(null, 'needs_phone');
    answer = { status: 'phone_mismatch', direct: true, bound: false, phone: null };
    await form.type('pricing-phone', '+14165550199');
    await form.press('[saveNumber]');
    expect(form.container.textContent).toContain('[notSent]');
    expect(form.container.textContent).not.toContain('[phoneInvalid]');
    expect(form.code()).toBeNull();
  });
});

describe('a buyer in their own browser', () => {
  it('resends to the number shown and can correct it, as before', async () => {
    const form = await mount(PHONE, 'sent');
    await form.press('[resend]');
    expect(posts.at(-1)?.body).toEqual({ checkoutRef: REF, resend: true, phone: PHONE });

    await form.press('[editNumber]');
    await form.type('pricing-phone', '+14165550102');
    answer = { status: 'sent', direct: true, bound: false, phone: '+14165550102' };
    await form.press('[saveNumber]');
    expect(posts.at(-1)?.body).toEqual({
      checkoutRef: REF,
      resend: true,
      phone: '+14165550102',
    });
  });

  it.each(['send_failed', 'invalid_phone'])(
    'still asks for a fresh code after %s',
    async (status) => {
      const form = await mount(null, status);
      await form.type('pricing-phone', PHONE);
      await form.press('[saveNumber]');
      expect(posts.at(-1)?.body).toMatchObject({ resend: true });
    },
  );
});
