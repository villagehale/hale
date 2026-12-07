export const CAPTCHA_VENDORS = ['recaptcha', 'hcaptcha', 'turnstile', 'other', 'none'] as const;
export type CaptchaVendor = (typeof CAPTCHA_VENDORS)[number];

/** Codes only. The page URL on the solver event is never kept. */
export interface CaptchaNote {
  vendor: CaptchaVendor;
  started: boolean;
  success: boolean | null;
  durationMs: number | null;
  startedAtMs: number | null;
}

export const CAPTCHA_TIMEOUT_MS = 120_000;

export function emptyCaptcha(): CaptchaNote {
  return { vendor: 'none', started: false, success: null, durationMs: null, startedAtMs: null };
}

export function captchaVendor(value: unknown): CaptchaVendor {
  if (value === 'recaptcha' || value === 'hcaptcha' || value === 'turnstile') return value;
  if (typeof value === 'string' && value.trim().length > 0) return 'other';
  return 'none';
}

/** Fold one Browser Use solver event. Ignores url, target, and anything else. */
export function noteCaptcha(
  log: CaptchaNote,
  event: { type: string; data: Record<string, unknown> },
  nowMs: number,
): CaptchaNote {
  if (event.type === 'BrowserUse.captchaSolverStarted') {
    const vendor = captchaVendor(event.data.vendor);
    return {
      vendor: vendor === 'none' ? 'other' : vendor,
      started: true,
      success: null,
      durationMs: null,
      startedAtMs: nowMs,
    };
  }
  if (event.type === 'BrowserUse.captchaSolverFinished') {
    const named = captchaVendor(event.data.vendor);
    const vendor = named === 'none' ? log.vendor : named;
    const duration =
      typeof event.data.durationMs === 'number'
        ? event.data.durationMs
        : log.startedAtMs !== null
          ? nowMs - log.startedAtMs
          : null;
    return {
      vendor: vendor === 'none' ? 'other' : vendor,
      started: true,
      success: event.data.success === true,
      durationMs: duration,
      startedAtMs: log.startedAtMs,
    };
  }
  return log;
}

export function solverDecision(
  log: CaptchaNote,
  nowMs: number,
  timeoutMs = CAPTCHA_TIMEOUT_MS,
): 'pending' | 'success' | 'failed' | 'timeout' {
  if (log.success === true) return 'success';
  if (log.success === false) return 'failed';
  if (log.started && log.startedAtMs !== null && nowMs - log.startedAtMs >= timeoutMs)
    return 'timeout';
  return 'pending';
}
