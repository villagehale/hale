import { describe, expect, it } from 'vitest';
import { dropInAppBrowserNoise, isInAppBrowserNoise } from './in-app-browser-noise';
import { POSTHOG_INIT_CONFIG } from './posthog-provider';

/** The frames of the 27 Prod rows (to 2026-12-01), as posthog-js sends them. */
const bridgeFrames = [
  {
    filename: 'iabjs://navigation_performance_logger_android',
    function: 'sendDataToNative',
    lineno: 1,
    colno: 11722,
    in_app: false,
  },
  {
    filename: 'iabjs://navigation_performance_logger_android',
    function: 'sendJsBlockingTimeMessage',
    lineno: 1,
    colno: 16303,
    in_app: false,
  },
  {
    filename: 'iabjs://navigation_performance_logger_android',
    function: '?',
    lineno: 1,
    colno: 20760,
    in_app: false,
  },
];

function exception(entries: Array<{ value: string; frames?: unknown[] }>) {
  return {
    uuid: '0',
    event: '$exception',
    properties: {
      $exception_list: entries.map(({ value, frames }) => ({
        type: 'Error',
        value,
        mechanism: { handled: false, synthetic: false },
        ...(frames ? { stacktrace: { type: 'raw', frames } } : {}),
      })),
    },
  };
}

const BRIDGE = 'Error invoking postMessage: Java object is gone';

describe('the in-app browser bridge error is not ours', () => {
  it('drops the Prod shape: every frame in the app-injected iabjs:// logger', () => {
    expect(isInAppBrowserNoise(exception([{ value: BRIDGE, frames: bridgeFrames }]))).toBe(true);
  });

  it('drops the bridge message when the browser gave no stack', () => {
    expect(isInAppBrowserNoise(exception([{ value: BRIDGE }]))).toBe(true);
  });

  it('keeps any exception with one frame of this site', () => {
    const ours = {
      filename: 'https://www.villagehale.com/_next/static/chunks/app.js',
      function: 'onScroll',
    };
    expect(
      isInAppBrowserNoise(exception([{ value: BRIDGE, frames: [...bridgeFrames, ours] }])),
    ).toBe(false);
    expect(
      isInAppBrowserNoise(exception([{ value: 'TypeError: x is undefined', frames: [ours] }])),
    ).toBe(false);
  });

  it('keeps an unrelated stackless error, and every event that is not an exception', () => {
    expect(isInAppBrowserNoise(exception([{ value: 'Script error.' }]))).toBe(false);
    expect(isInAppBrowserNoise({ event: 'landing_scroll', properties: { depth: 25 } })).toBe(false);
    expect(isInAppBrowserNoise({ event: '$exception', properties: {} })).toBe(false);
    expect(isInAppBrowserNoise(null)).toBe(false);
  });

  it('runs in the live before_send, and leaves funnel events alone', () => {
    const send = POSTHOG_INIT_CONFIG.before_send as (event: unknown) => unknown;
    expect(send(exception([{ value: BRIDGE, frames: bridgeFrames }]))).toBeNull();
    const scroll = {
      uuid: '1',
      event: 'landing_scroll',
      properties: { depth: 25, utm_source: 'meta' },
    };
    expect(send(scroll)).toMatchObject({
      event: 'landing_scroll',
      properties: { depth: 25, utm_source: 'meta' },
    });
    expect(dropInAppBrowserNoise(scroll)).toBe(scroll);
  });
});
