import { readFileSync } from 'node:fs';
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
  it('ready is the boarding pass, the tracker and the navy pay button', () => {
    const page = html('ready');
    expect(page).toContain('Swim Kids 3');
    expect(page).toContain('Sam');
    expect(page).not.toMatch(/\{[^{}]*\}/);
    expect(page).toContain('City of Toronto');
    expect(page).toContain('$18.15');
    expect(page).toContain('Found');
    expect(page).toContain('Filled');
    expect(page).toContain('Pay');
    expect(page).toContain('Calendar');
    expect(page).toContain('9:40');
    expect(page).toContain('Pay $18.15 on Toronto&#x27;s site');
    expect(page).toContain('Hale doesn&#x27;t store your card.');
    expect(page).toContain('After you pay, it lands here');
    expect(page).toContain('ph-no-capture');
    expect(page).not.toMatch(/<input|<form/i);
    expect(page).not.toMatch(/box-shadow/i);
  });

  it('omits the total when the price is not known', () => {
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
    expect(page).not.toContain('>Total<');
    expect(page).toContain('Pay on Toronto&#x27;s site');
  });

  it('paying fills the frame with fit=1 and ui=false and does not ask for a card', () => {
    const page = html('paying');
    expect(page).toContain('fit=1');
    expect(page).toContain('ui=false');
    expect(page).toContain('allow="autoplay; payment; publickey-credentials-get"');
    expect(page).toContain('referrerPolicy="no-referrer"');
    expect(page).not.toContain('clipboard');
    expect(page).toContain('Swim Kids 3 · Sam');
    expect(page).toContain('$18.15');
    expect(page).toContain('9:40');
    expect(page).toContain('left');
    expect(page).toContain('Found');
    expect(page).toContain('Pay');
    expect(page).toContain('Calendar');
    expect(page).toContain(PAYMENT_COPY.needHelp);
    expect(page).toContain('I&#x27;m done');
    expect(page).not.toContain(`>${PAYMENT_COPY.help}<`);
    expect(page).not.toContain(`>${PAYMENT_COPY.leave}<`);
    expect(page).not.toMatch(/<input|<form/i);
    expect(page).not.toMatch(/card number|cvv|cvc|postal/i);
    expect(page).not.toMatch(/box-shadow/i);
  });

  it('paid links the calendar preview and goes back to texts', () => {
    const page = html('paid');
    expect(page).toContain('You&#x27;re in!');
    expect(page).toContain('A-48213');
    expect(page).toContain('href="/api/ics/event/preview"');
    expect(page).toContain('Added to your Google Calendar');
    expect(page).toContain('Back to texts');
    expect(page).toContain(SMS);
  });

  it('a paid payload with only a token still links the calendar file', () => {
    const view = paymentPreviewFixture('paid');
    if (!view) throw new Error('paid');
    const page = renderToStaticMarkup(
      createElement(PaymentHandoff, {
        code: 'preview',
        smsHref: SMS,
        fallbackHost: view.providerHost,
        initial: { ...view, calendar: null },
        preview: true,
      }),
    );
    expect(page).toContain('href="/api/ics/event/preview"');
    expect(page).toContain('Add to calendar');
  });

  it('expired shows the re-grab and full shows the other times', () => {
    const expired = html('expired');
    expect(expired).toContain('The hold');
    expect(expired).toContain('ran out.');
    expect(expired).toContain('Swim Kids 3');
    expect(expired).toContain('I&#x27;m grabbing Sam&#x27;s spot again.');
    expect(expired).toContain('Try 1 of 2');
    expect(expired).not.toContain('Pay $18.15');

    const full = html('full');
    expect(full).toContain('That class');
    expect(full).toContain('filled up.');
    expect(full).toContain('Join the waitlist');
    expect(full).toContain('Hold this one');
    expect(full).toContain('Swim Kids 3 · Sunday');
  });

  it('draws the site wordmark, not a typed Hale', () => {
    const page = html('ready');
    expect(page).toContain('viewBox="0 0 905.840370 590.701960"');
    expect(page).toContain('/connect/hale-logo.jpeg');
    expect(page).not.toContain('class="wordmark"');
    const pathOf = (file: URL) => {
      const match = readFileSync(file, 'utf8').match(/d="([^"]+)"/);
      if (!match) throw new Error(file.pathname);
      return match[1];
    };
    expect(pathOf(new URL('../../wordmark.tsx', import.meta.url))).toBe(
      pathOf(new URL('../../../../../site/components/wordmark.tsx', import.meta.url)),
    );
  });

  it('leaving the payment page uses the stopped ticket', () => {
    const view = paymentPreviewFixture('paying');
    if (!view) throw new Error('paying');
    const page = renderToStaticMarkup(
      createElement(PaymentHandoff, {
        code: 'preview',
        smsHref: SMS,
        fallbackHost: view.providerHost,
        initial: view,
        preview: true,
        startLeft: true,
      }),
    );
    expect(page).toContain(PAYMENT_COPY.leftHeading);
    expect(page).toContain(PAYMENT_COPY.leftLine);
    expect(page).toContain('Text Hale');
    expect(page).toContain(SMS);
    expect(page).toContain('Found');
    expect(page).toContain('Pay');
    expect(page).toContain('Calendar');
    expect(page).toContain('viewBox="0 0 905.840370 590.701960"');
    expect(page).toContain('City of Toronto');
    expect(page).not.toMatch(/<input|<form/i);
  });

  it('failed follows the stopped ticket and does not claim a charge', () => {
    const page = html('failed');
    expect(page).toContain('Payment didn&#x27;t finish.');
    expect(page).toContain('The provider did not confirm it.');
    expect(page).toContain('Text Hale');
    expect(page).toContain('Found');
    expect(page).not.toMatch(/charged|refund/i);
  });

  it('never paints an unfilled placeholder, on a stub or a real payload', () => {
    const ready = paymentPreviewFixture('ready');
    if (!ready) throw new Error('ready');
    const page = renderToStaticMarkup(
      createElement(PaymentHandoff, {
        code: 'preview',
        smsHref: SMS,
        fallbackHost: ready.providerHost,
        initial: {
          ...ready,
          child: '{kid}',
          program: 'Swim {kid}',
          calendar: ready.calendar ? { ...ready.calendar, title: 'Swim Kids 3 · {kid}' } : null,
        },
        preview: true,
      }),
    );
    expect(page).not.toMatch(/\{[^{}]*\}/);
    expect(page).toContain('Swim');
    expect(page).not.toContain('Spot held for');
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
    expect(page).not.toContain('{kid}');
    expect(page).not.toContain('Ada');
    expect(page).not.toContain('live.browser-use.com');
    expect(page).not.toContain('real-code');
  });

  it('has no pitch and no drop shadow', () => {
    const page = ['ready', 'paying', 'paid', 'expired', 'full', 'failed'].map(html).join('\n');
    expect(page).not.toMatch(/founding|first 100/i);
    const css = readFileSync(new URL('./screen.module.css', import.meta.url), 'utf8');
    expect(css).not.toMatch(/box-shadow\s*:/);
    expect(css).toContain('border-radius: calc(22px - 1.5px) calc(22px - 1.5px) 0 0;');
  });
});
