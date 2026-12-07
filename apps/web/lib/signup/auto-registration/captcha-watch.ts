export const CAPTCHA_VENDORS = ['recaptcha', 'hcaptcha', 'turnstile', 'other', 'none'] as const;

export type CaptchaVendor = (typeof CAPTCHA_VENDORS)[number];

export const CAPTCHA_STARTED = 'BrowserUse.captchaSolverStarted';
export const CAPTCHA_FINISHED = 'BrowserUse.captchaSolverFinished';

export interface CaptchaEvent {
  method: string;
  params: Record<string, unknown>;
}

export interface CaptchaWatch {
  vendor: CaptchaVendor;
  solverSuccess: boolean | null;
  solveMs: number | null;
  pending: boolean;
}

export interface CaptchaFeed {
  snapshot(): readonly CaptchaEvent[];
  close(): void;
}

const EMPTY: CaptchaWatch = {
  vendor: 'none',
  solverSuccess: null,
  solveMs: null,
  pending: false,
};

export function captchaVendorOf(raw: unknown): CaptchaVendor {
  if (typeof raw !== 'string') return 'none';
  const value = raw
    .trim()
    .toLowerCase()
    .replace(/[\s._-]+/g, '');
  if (!value) return 'none';
  if (value.includes('recaptcha')) return 'recaptcha';
  if (value.includes('hcaptcha')) return 'hcaptcha';
  if (value.includes('turnstile')) return 'turnstile';
  return 'other';
}

export function captchaEventFrom(record: {
  type?: string;
  method?: string;
  data?: Record<string, unknown>;
  params?: Record<string, unknown>;
}): CaptchaEvent | null {
  const fromData = typeof record.data?.method === 'string' ? record.data.method : undefined;
  const method =
    record.method ??
    fromData ??
    (record.type === CAPTCHA_STARTED || record.type === CAPTCHA_FINISHED ? record.type : undefined);
  if (method !== CAPTCHA_STARTED && method !== CAPTCHA_FINISHED) return null;
  return { method, params: { ...(record.data ?? {}), ...(record.params ?? {}) } };
}

export function foldCaptcha(events: readonly CaptchaEvent[]): CaptchaWatch {
  const open = new Set<string>();
  let vendor: CaptchaVendor = 'none';
  let solverSuccess: boolean | null = null;
  let solveMs: number | null = null;
  let saw = false;
  for (const event of events) {
    const id = typeof event.params.targetId === 'string' ? event.params.targetId : 'page';
    const next = captchaVendorOf(event.params.vendor);
    if (next !== 'none') vendor = next;
    saw = true;
    if (event.method === CAPTCHA_STARTED) open.add(id);
    if (event.method === CAPTCHA_FINISHED) {
      open.delete(id);
      solverSuccess = event.params.success === true;
      solveMs = typeof event.params.durationMs === 'number' ? event.params.durationMs : null;
    }
  }
  if (!saw) return EMPTY;
  return {
    vendor: vendor === 'none' ? 'other' : vendor,
    solverSuccess,
    solveMs,
    pending: open.size > 0,
  };
}

const SHOT_KEYS = ['screenshot', 'screenshot_url', 'screenshotUrl'] as const;

/** An https picture of the page. A live view or an API key in the URL is not one. */
export function screenshotFrom(
  params: Record<string, unknown>,
  secrets: readonly string[],
): string | null {
  for (const key of SHOT_KEYS) {
    const value = params[key];
    if (typeof value !== 'string' || !value.startsWith('https://')) continue;
    if (value.includes('live.browser-use.com')) continue;
    if (secrets.some((secret) => secret.length > 0 && value.includes(secret))) continue;
    return value;
  }
  return null;
}

/**
 * CDP frames for `BrowserUse.captchaSolverStarted` and `captchaSolverFinished`.
 * The URL is a credential: this does not log it. Playwright's CDP session does
 * not deliver these events, so this is a second WebSocket, as the Browser Use
 * captcha docs describe.
 */
export function openCaptchaFeed(cdpUrl: string): CaptchaFeed {
  const events: CaptchaEvent[] = [];
  let socket: WebSocket;
  try {
    socket = new WebSocket(cdpUrl);
  } catch {
    return { snapshot: () => events, close: () => undefined };
  }
  socket.addEventListener('message', (message) => {
    try {
      const parsed = JSON.parse(String(message.data)) as {
        method?: string;
        params?: Record<string, unknown>;
      };
      const event = captchaEventFrom(parsed);
      if (event) events.push(event);
    } catch {
      // A frame that is not JSON is not a captcha event.
    }
  });
  return {
    snapshot: () => events,
    close: () => {
      socket.close();
    },
  };
}
