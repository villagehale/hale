import type { CaptureResult } from 'posthog-js';

/**
 * Errors that Instagram's and Facebook's in-app browsers throw from their OWN injected
 * scripts, never from this site's code.
 *
 * 2026-12-01 ad-funnel read: 27 Meta Android visitors (19 Instagram, 8 Facebook) logged
 * `Error invoking postMessage: Java object is gone`. Every frame of every one of them is in
 * `iabjs://navigation_performance_logger_android` (`sendJsBlockingTimeMessage` →
 * `sendDataToNative`). That is the in-app browser's performance logger posting to its
 * Android JavaScript bridge after the app has already torn the bridge down (the visitor is
 * leaving, about 39 seconds in on average). PostHog, the Meta pixel and our code never call
 * it, and we can't guard a script the app injects. It is an uncaught error in that other
 * script, so it does not stop this page's own listeners.
 *
 * This drops such an exception before it is sent, so error tracking only shows this site's
 * errors. An exception with even one frame outside the app's `iabjs://` scripts is kept.
 */
const IN_APP_SCRIPT = /^iabjs:\/\//i;
const BRIDGE_GONE = /Java object is gone/i;

interface ExceptionFrame {
  filename?: unknown;
}

interface ExceptionEntry {
  value?: unknown;
  stacktrace?: { frames?: unknown } | null;
}

function framesOf(entry: ExceptionEntry): ExceptionFrame[] {
  const frames = entry.stacktrace?.frames;
  return Array.isArray(frames) ? (frames as ExceptionFrame[]) : [];
}

function isInAppScriptError(entry: ExceptionEntry): boolean {
  const frames = framesOf(entry);
  if (frames.length > 0) {
    return frames.every(
      (frame) => typeof frame.filename === 'string' && IN_APP_SCRIPT.test(frame.filename),
    );
  }
  // No stack at all: only the bridge's own message, which no code of ours can produce.
  return typeof entry.value === 'string' && BRIDGE_GONE.test(entry.value);
}

/** True for an `$exception` that came entirely from an in-app browser's injected script. */
export function isInAppBrowserNoise(
  event: Pick<CaptureResult, 'event' | 'properties'> | null,
): boolean {
  if (!event || event.event !== '$exception') return false;
  const list = (event.properties as Record<string, unknown> | undefined)?.$exception_list;
  if (!Array.isArray(list) || list.length === 0) return false;
  return (list as ExceptionEntry[]).every(isInAppScriptError);
}

/** `before_send` step: the in-app browser's own errors are not sent. */
export function dropInAppBrowserNoise<T extends Pick<CaptureResult, 'event' | 'properties'> | null>(
  event: T,
): T | null {
  return isInAppBrowserNoise(event) ? null : event;
}
