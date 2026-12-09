import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { previewStandInSrc } from './live-frame';
import { TakeoverFrame, TakeoverScreen } from './takeover';

const LIVE = 'https://live.browser-use.com/s/fixture-live-view-token';
const HOST = 'register.example-rec.test';

describe('TakeoverFrame', () => {
  it('keeps the desktop frame when the phone flag is off', () => {
    const html = renderToStaticMarkup(createElement(TakeoverFrame, { liveUrl: LIVE, host: HOST }));
    expect(html).toContain(`src="${LIVE}"`);
    expect(html).toContain('allow="autoplay"');
    expect(html).toContain('referrerPolicy="no-referrer"');
    expect(html).not.toContain('clipboard');
    expect(html).not.toContain('fit=1');
  });

  it('fits the phone and still withholds clipboard access', () => {
    const html = renderToStaticMarkup(
      createElement(TakeoverFrame, { liveUrl: LIVE, host: HOST, phoneViewport: true }),
    );
    expect(html).toContain('fit=1');
    expect(html).toContain('ui=false');
    expect(html).toContain('allow="autoplay; payment; publickey-credentials-get"');
    expect(html).not.toContain('clipboard');
    expect(html).toContain('https://live.browser-use.com/s/fixture-live-view-token');
  });

  it('refuses a live view that is not Browser Use when the phone flag is on', () => {
    const html = renderToStaticMarkup(
      createElement(TakeoverFrame, {
        liveUrl: 'https://evil.example/s/token',
        host: HOST,
        phoneViewport: true,
      }),
    );
    expect(html).toBe('');
  });
});

describe('the takeover phone frame', () => {
  it('fills the preview with the same fit and a done control', () => {
    const html = renderToStaticMarkup(
      createElement(TakeoverScreen, {
        code: 'preview',
        host: HOST,
        title: 'Sign in',
        description: null,
        smsHref: null,
        phoneViewport: true,
        initialLiveUrl: previewStandInSrc(),
        allowPreviewSrc: true,
      }),
    );
    expect(html).toContain('fit=1');
    expect(html).toContain('ui=false');
    expect(html).toContain('I&#x27;m done');
    expect(html).toContain('Help');
    expect(html).not.toMatch(/<input|<form/i);
  });
});
