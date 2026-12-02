// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONSENT_STORAGE_KEY } from '~/lib/site/consent';
import { wakeRecorder } from './posthog-provider';

const recorder = { started: false };
const client = { sessionRecordingStarted: () => recorder.started };
const atRecorder = vi.fn();
const atPage = vi.fn();

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv('NEXT_PUBLIC_POSTHOG_REPLAY_ENABLED', 'true');
  recorder.started = false;
  // rrweb listens on the document, the page's own code on the window.
  document.addEventListener('scroll', atRecorder, { capture: true });
  window.addEventListener('scroll', atPage);
});

afterEach(() => {
  document.removeEventListener('scroll', atRecorder, { capture: true });
  window.removeEventListener('scroll', atPage);
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('wakeRecorder', () => {
  it('sends one scroll to the recorder once it listens, and none to the page', () => {
    wakeRecorder(client);
    vi.advanceTimersByTime(2_000);
    expect(atRecorder).not.toHaveBeenCalled();
    recorder.started = true;
    vi.advanceTimersByTime(10_000);
    expect(atRecorder).toHaveBeenCalledTimes(1);
    expect(atPage).not.toHaveBeenCalled();
    window.dispatchEvent(new Event('scroll'));
    expect(atPage).toHaveBeenCalledTimes(1);
  });

  it('gives up when the recorder never starts', () => {
    wakeRecorder(client);
    vi.advanceTimersByTime(60_000);
    expect(vi.getTimerCount()).toBe(0);
    recorder.started = true;
    vi.advanceTimersByTime(60_000);
    expect(atRecorder).not.toHaveBeenCalled();
  });

  it('does nothing while replay is off', () => {
    vi.stubEnv('NEXT_PUBLIC_POSTHOG_REPLAY_ENABLED', '');
    recorder.started = true;
    wakeRecorder(client);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('the provider', () => {
  async function visit(consent: 'granted' | 'denied'): Promise<void> {
    vi.useRealTimers();
    vi.resetModules();
    vi.stubEnv('NEXT_PUBLIC_POSTHOG_KEY', 'phc_test_key');
    vi.stubEnv('NEXT_PUBLIC_POSTHOG_WEB_ENABLED', 'true');
    window.localStorage.setItem(CONSENT_STORAGE_KEY, consent);
    recorder.started = true;
    vi.doMock('posthog-js', () => ({
      default: { ...client, __loaded: true, register: () => undefined, get_distinct_id: () => 'x' },
    }));
    const { PostHogProvider } = await import('./posthog-provider');
    const root = createRoot(document.body.appendChild(document.createElement('div')));
    const props = { locale: 'en' } as Parameters<typeof PostHogProvider>[0];
    await act(async () => root.render(createElement(PostHogProvider, props, 'page')));
    await new Promise((resolve) => setTimeout(resolve, 600));
    await act(async () => root.unmount());
    vi.doUnmock('posthog-js');
    window.localStorage.clear();
  }

  it('wakes the recorder of a visitor who consented', async () => {
    await visit('granted');
    expect(atRecorder).toHaveBeenCalledTimes(1);
  });

  it('touches nothing for one who did not', async () => {
    await visit('denied');
    expect(atRecorder).not.toHaveBeenCalled();
  });
});
