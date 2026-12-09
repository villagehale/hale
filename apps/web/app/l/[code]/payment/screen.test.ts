import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { previewStandInSrc } from '../live-frame';
import { paymentPreviewFixture } from './client';
import { PAYMENT_COPY } from './copy';
import { PaymentHandoff } from './screen';

const SMS = 'sms:+14165550100';

function html(state: string) {
  const view = paymentPreviewFixture(state);
  if (!view) throw new Error(state);
  return renderToStaticMarkup(
    createElement(PaymentHandoff, {
      code: 'preview',
      smsHref: SMS,
      fallbackHost: view.providerHost,
      initial: view,
      preview: true,
      liveSrc: state === 'paying' ? previewStandInSrc() : null,
    }),
  );
}

describe('the payment page', () => {
  it('ready names the program, the child, the provider and the price, and the pay action', () => {
    const page = html('ready');
    expect(page).toContain('Preschool swim');
    expect(page).toContain('Ada');
    expect(page).toContain('Halton Hills');
    expect(page).toContain('$98');
    expect(page).toContain('Pay Halton Hills');
    expect(page).toContain('You pay on haltonhills.perfectmind.com.');
    expect(page).toContain('ph-no-capture');
    expect(page).not.toMatch(/<input|<form/i);
  });

  it('omits the price row when the price is not known', () => {
    const view = paymentPreviewFixture('ready');
    if (!view) throw new Error('ready');
    const page = renderToStaticMarkup(
      createElement(PaymentHandoff, {
        code: 'preview',
        smsHref: SMS,
        fallbackHost: view.providerHost,
        initial: { ...view, price: null },
        preview: true,
      }),
    );
    expect(page).not.toContain('>Price<');
    expect(page).toContain('Pay Halton Hills');
  });

  it('paying fills the frame with fit=1 and ui=false and does not ask for a card', () => {
    const page = html('paying');
    expect(page).toContain('fit=1');
    expect(page).toContain('ui=false');
    expect(page).toContain('allow="autoplay; payment; publickey-credentials-get"');
    expect(page).toContain('referrerPolicy="no-referrer"');
    expect(page).not.toContain('clipboard');
    expect(page).toContain(PAYMENT_COPY.help);
    expect(page).toContain(PAYMENT_COPY.leave);
    expect(page).not.toMatch(/<input|<form/i);
    expect(page).not.toMatch(/card number|cvv|cvc|postal/i);
  });

  it('paid offers the calendar file', () => {
    const page = html('paid');
    expect(page).toContain('Paid');
    expect(page).toContain('The provider confirmed payment.');
    expect(page).toContain('href="/api/ics/event/preview"');
    expect(page).toContain('Add to calendar');
    expect(page).toContain(SMS);
  });

  it('expired and full say what happens next', () => {
    const expired = html('expired');
    expect(expired).toContain('This hold expired');
    expect(expired).toContain('Preschool swim');
    expect(expired).toContain('The payment page closed before it was paid.');
    expect(expired).toContain('Text Hale if you still want this spot.');
    expect(expired).not.toContain('Pay Halton Hills');

    const full = html('full');
    expect(full).toContain('This section is full');
    expect(full).toContain('Preschool swim filled before payment finished.');
    expect(full).toContain('Text Hale if you want another section.');
  });

  it('failed does not claim a charge', () => {
    const page = html('failed');
    expect(page).toContain('Payment didn&#x27;t finish');
    expect(page).toContain('The provider did not confirm it.');
    expect(page).not.toMatch(/charged|refund/i);
  });

  it('a real link paints no child and no live view until the state loads', () => {
    const page = renderToStaticMarkup(
      createElement(PaymentHandoff, {
        code: 'real-code',
        smsHref: SMS,
        fallbackHost: 'haltonhills.perfectmind.com',
        initial: null,
      }),
    );
    expect(page).toContain('Opening the payment page.');
    expect(page).not.toContain('Ada');
    expect(page).not.toContain('live.browser-use.com');
    expect(page).not.toContain('real-code');
  });

  it('has no pitch', () => {
    const page = ['ready', 'paying', 'paid', 'expired', 'full', 'failed'].map(html).join('\n');
    expect(page).not.toMatch(/founding|first 100/i);
  });
});
