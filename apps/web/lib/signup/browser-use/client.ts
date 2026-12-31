import { spawn } from 'node:child_process';
import { browserUseRecordEnabled } from './flag';
import { liveViewUrl } from './live-view';

/**
 * Minimal REST client for Browser Use Cloud API v4 (US region).
 *
 * Auth is the `X-Browser-Use-API-Key` header, read from BROWSER_USE_API_KEY on
 * the server only. `fetch` is injected so tests drive recorded fixtures and no
 * request leaves the process. Live-view and CDP URLs it returns are credentials:
 * never log them and never write them to audit rows.
 */

/** The operator dry run watches the live view at a phone size. */
export const PHONE_VIEWER = { width: 390, height: 844 } as const;
export const BROWSER_USE_API_KEY_ENV = 'BROWSER_USE_API_KEY';
export const BROWSER_USE_API_BASE = 'https://api.browser-use.com/api/v4';

export type BrowserUseRunStatus =
  | 'queued'
  | 'dispatching'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled';

export const TERMINAL_RUN_STATUSES: readonly BrowserUseRunStatus[] = [
  'completed',
  'failed',
  'cancelled',
];

/**
 * Model ids Hale sends on POST /api/v4/runs.
 *
 * The default for every run is Browser Use's hosted `deepseek-v4.1-flash`
 * (Barton's temporary launch exception, 2026-12-15). The signup worker may send
 * `gemini-4-hydrogen` or `gemini-4-neon` only when `browser-use-signup-gemini-gcp`
 * is exactly on. Watch stays on DeepSeek. Claude, Luna, and `gemini-3.8-flash`
 * are not ids this type allows.
 */
export type BrowserUseModel = 'deepseek-v4.1-flash' | 'gemini-4-hydrogen' | 'gemini-4-neon';

export interface BrowserUseRunRequest {
  task: string;
  outputSchema: Record<string, unknown>;
  model: BrowserUseModel;
  /**
   * Omitted on the wire. Hale does not send OpenAI reasoning effort or any
   * other modelParams; the pinned model runs on its defaults.
   */
  modelParams?: Record<string, unknown>;
  sessionId?: string;
  /**
   * `proxyCountryCode: null` runs without Browser Use's residential proxy; the
   * API defaults to a US residential proxy when the field is omitted.
   */
  browserSettings?: {
    profileId?: string;
    record?: boolean;
    proxyCountryCode?: string | null;
    allowResizing?: boolean;
  };
  keepAlive?: number;
  agentmail: false;
  maxCostUsd: number;
  /** Run-scoped secrets the agent types by alias. Never logged. */
  secretBindings?: BrowserUseSecretBinding[];
}

/**
 * Browser Use solves reCAPTCHA and hCaptcha when a browser is created with this.
 * A run does not send the field. The operator dry-run omits it instead, so the
 * API default (solver on) stays, and `solveCaptchas: false` is never sent.
 * Turnstile stays with the stealth browser. An explicit `false` from GET /browsers
 * means the solver is off, and that signup run stops.
 */
const CAPTCHA_SOLVER_ON = { solveCaptchas: true } as const;

/** A credential typed by alias, only into fields on `allowedDomains`. */
export interface BrowserUseSecretBinding {
  alias: string;
  source: { type: 'inline'; value: string };
  allowedDomains: string[];
}

export interface BrowserUseRunSummary {
  id: string;
  status: BrowserUseRunStatus;
  sessionId: string;
  output: unknown;
  error: string | null;
  totalCostUsd: string | null;
}

/** GET /sessions/{id}/cost. Fixed-6-decimal strings. totalCostUsd includes browser and proxy. */
export interface BrowserUseSessionCost {
  sessionId: string;
  numRuns: number;
  llmCostUsd: string;
  searchCostUsd: string;
  browserCostUsd: string;
  proxyCostUsd: string;
  proxyUsedMb: string;
  totalCostUsd: string;
}

export type BrowserUseQueueStatus =
  | 'pending'
  | 'dispatching'
  | 'consumed'
  | 'cancelled'
  | 'superseded'
  | 'failed';

/**
 * One message on a V4 session queue. `runId` is set once it dispatches.
 * `needsConfirmation` holds the turn until the caller authorizes another charged run.
 */
export interface BrowserUseQueuedMessage {
  id: number;
  sessionId: string;
  runId: string | null;
  status: BrowserUseQueueStatus;
  needsConfirmation: boolean;
}

export interface BrowserUseRunEvent {
  id: number;
  type: string;
  data: Record<string, unknown>;
}

export interface BrowserUseApi {
  createProfile(input: { name: string; userId: string }): Promise<{ id: string }>;
  deleteProfile(profileId: string): Promise<void>;
  createBrowser(input: {
    profileId: string;
    timeoutMinutes: number;
    proxyCountryCode: string | null;
  }): Promise<{
    id: string;
    cdpUrl: string | null;
  }>;
  /**
   * GET /browsers/{id}. `cdpUrl` is a credential: never logged, never stored. `solveCaptchas`
   * is the setting in effect, or null when the answer does not say. `recordingReady` is
   * whether Browser Use returned a recording URL; the URL itself is a credential and is
   * not returned. `recordingAvailable` is null when the answer does not say.
   */
  getBrowser(browserId: string): Promise<{
    id: string;
    cdpUrl: string | null;
    solveCaptchas: boolean | null;
    recordingAvailable: boolean | null;
    recordingReady: boolean;
  }>;
  /**
   * The active browser for this agent session, or null when the list has none.
   * `cdpUrl` and `liveUrl` on the list are credentials and are not returned.
   */
  browserForSession(sessionId: string): Promise<string | null>;
  stopBrowser(browserId: string): Promise<void>;
  createRun(input: BrowserUseRunRequest): Promise<{ id: string; sessionId: string }>;
  getRunStatus(runId: string): Promise<BrowserUseRunStatus>;
  getRun(runId: string): Promise<BrowserUseRunSummary>;
  getRunEvents(
    runId: string,
    after: number,
  ): Promise<{ events: BrowserUseRunEvent[]; nextAfter: number | null }>;
  cancelRun(runId: string): Promise<void>;
  /** Everything the session cost so far, browser time and proxy included. */
  getSessionCost(sessionId: string): Promise<BrowserUseSessionCost>;
  /** POST /sessions/{id}/queue: the next turn of the same session and browser. */
  queueSessionMessage(
    sessionId: string,
    input: { text: string; interrupt: boolean },
  ): Promise<BrowserUseQueuedMessage>;
  /** Authorizes a held turn. Browser Use rejects this combined with text. */
  confirmQueuedMessage(sessionId: string, messageId: number): Promise<BrowserUseQueuedMessage>;
  getQueuedMessage(sessionId: string, messageId: number): Promise<BrowserUseQueuedMessage>;
  /** PATCH /sessions/{id}/cost-cap: caps the session's active run. */
  setSessionCostCap(sessionId: string, maxCostUsd: number): Promise<void>;
}

export class BrowserUseApiError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
    /** Browser Use's own `detail`, redacted and cut to ~500 chars. Never a key or a body echo. */
    readonly detail: string | null = null,
  ) {
    super(`browser use ${path} answered ${status}`);
    this.name = 'BrowserUseApiError';
  }
}

const DETAIL_MAX_CHARS = 500;

/**
 * Keeps only Browser Use's `detail` (or `message`/`error`), and from a validation
 * list only `loc`, `msg` and `type`, so an echoed request body (task text,
 * secretBindings) never reaches a log. URLs, emails, phone-like digit runs and
 * key-shaped tokens are masked.
 */
export function browserUseErrorDetail(body: string): string | null {
  let text = body;
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      const detail = obj.detail ?? obj.message ?? obj.error;
      if (detail === undefined) return null;
      if (Array.isArray(detail)) {
        text = JSON.stringify(
          detail.map((item) => {
            if (!item || typeof item !== 'object') return item;
            const { loc, msg, type } = item as Record<string, unknown>;
            return { loc, msg, type };
          }),
        );
      } else {
        text = typeof detail === 'string' ? detail : JSON.stringify(detail);
      }
    }
  } catch {
    // Not JSON: keep the raw text, masked below.
  }
  text = text
    .replace(/https?:\/\/\S+/gi, '[url]')
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '[email]')
    .replace(/\+?\d[\d\s().-]{6,}\d/g, '[number]')
    .replace(/\b(?:bu_|sk-|pk_|Bearer\s+)[A-Za-z0-9._-]+/g, '[secret]')
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '[token]')
    .trim();
  if (!text) return null;
  return text.length > DETAIL_MAX_CHARS ? `${text.slice(0, DETAIL_MAX_CHARS)}…` : text;
}

export async function readErrorDetail(response: Response): Promise<string | null> {
  try {
    return browserUseErrorDetail(await response.text());
  } catch {
    return null;
  }
}

/** The browser said its captcha solver is off, so the signup run does not continue. */
export class CaptchaSolverNotOff extends BrowserUseApiError {
  override name = 'CaptchaSolverNotOff';
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** A live view to show at phone size. A resume without a URL is not one. */
function phoneViewerUrl(event: BrowserUseRunEvent): string | null {
  if (event.type !== 'browser.ready' && event.type !== 'browser.reattached') return null;
  return liveViewUrl(event.data.live_view_url);
}

/**
 * Opens the live view at phone size on the operator's machine. A signup poll
 * never starts a window: this runs only while the dry run is armed. The URL
 * is a credential and is not logged. When no opener is installed, that absence
 * is named and the events still return.
 */
function openPhoneViewerWindow(url: string, size: { width: number; height: number }): void {
  if (process.env.AUTO_REGISTRATION_DRY_RUN_LIVE !== '1' || process.env.VITEST) return;
  const windowSize = `--window-size=${size.width},${size.height}`;
  const app = `--app=${url}`;
  const commands =
    process.platform === 'darwin'
      ? [{ cmd: 'open', args: ['-na', 'Google Chrome', '--args', app, windowSize] }]
      : [
          { cmd: 'google-chrome', args: [app, windowSize] },
          { cmd: 'chromium', args: [app, windowSize] },
          { cmd: 'chromium-browser', args: [app, windowSize] },
        ];
  launchPhoneViewer(commands, 0);
}

function launchPhoneViewer(
  commands: readonly { cmd: string; args: string[] }[],
  index: number,
): void {
  const command = commands[index];
  if (!command) {
    console.warn({ missing: 'phone_viewer' }, 'browser use: phone viewer did not open');
    return;
  }
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(command.cmd, command.args, { detached: true, stdio: 'ignore' });
  } catch {
    launchPhoneViewer(commands, index + 1);
    return;
  }
  child.once('error', () => {
    launchPhoneViewer(commands, index + 1);
  });
  child.unref();
}

export function browserUseApi(options: {
  apiKey: string;
  fetch: FetchLike;
  baseUrl?: string;
  /**
   * `true` is the operator dry-run: omit the field so the API default solver stays
   * on. Unset is signup: the browser is created with `solveCaptchas: true`. A run
   * never sends the field. `false` is not sent.
   */
  solveCaptchas?: boolean;
  /**
   * Opens the phone-size live view. Tests pass a fake. Unset opens it on the
   * operator's machine only while the dry run is armed.
   */
  openPhoneViewer?: (url: string, size: { width: number; height: number }) => void;
}): BrowserUseApi {
  const openPhoneViewer = options.openPhoneViewer ?? openPhoneViewerWindow;
  const base = (options.baseUrl ?? BROWSER_USE_API_BASE).replace(/\/+$/, '');
  const omitSolverField = options.solveCaptchas === true;
  const call = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const response = await options.fetch(`${base}${path}`, {
      method,
      headers: {
        'X-Browser-Use-API-Key': options.apiKey,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      throw new BrowserUseApiError(
        response.status,
        path.split('?')[0] ?? path,
        await readErrorDetail(response),
      );
    }
    if (response.status === 204) return undefined as T;
    const text = await response.text();
    return (text ? JSON.parse(text) : undefined) as T;
  };
  const id = (value: string) => encodeURIComponent(value);
  return {
    async createProfile(input) {
      const profile = await call<{ id: string }>('POST', '/profiles', input);
      return { id: profile.id };
    },
    async deleteProfile(profileId) {
      try {
        await call('DELETE', `/profiles/${id(profileId)}`);
      } catch (error) {
        // Already gone. Callers that treat every throw as "still there" would
        // keep the sealed login forever.
        if (error instanceof BrowserUseApiError && error.status === 404) return;
        throw error;
      }
    },
    async createBrowser(input) {
      const browser = await call<{ id: string; cdpUrl?: string | null }>('POST', '/browsers', {
        profileId: input.profileId,
        timeout: input.timeoutMinutes,
        proxyCountryCode: input.proxyCountryCode,
        enableRecording: browserUseRecordEnabled(),
        ...(omitSolverField ? {} : CAPTCHA_SOLVER_ON),
      });
      return { id: browser.id, cdpUrl: browser.cdpUrl ?? null };
    },
    async getBrowser(browserId) {
      const browser = await call<{
        id: string;
        cdpUrl?: string | null;
        solveCaptchas?: boolean;
        recordingAvailable?: boolean;
        recordingUrl?: string | null;
      }>('GET', `/browsers/${id(browserId)}`);
      return {
        id: browser.id,
        cdpUrl: browser.cdpUrl ?? null,
        solveCaptchas: browser.solveCaptchas ?? null,
        recordingAvailable:
          typeof browser.recordingAvailable === 'boolean' ? browser.recordingAvailable : null,
        recordingReady: typeof browser.recordingUrl === 'string' && browser.recordingUrl.length > 0,
      };
    },
    async browserForSession(sessionId) {
      const query = new URLSearchParams({
        agentSessionId: sessionId,
        filterBy: 'active',
        pageSize: '10',
        pageNumber: '1',
      });
      const page = await call<{ items?: Array<{ id?: unknown; status?: unknown }> }>(
        'GET',
        `/browsers?${query.toString()}`,
      );
      const match = (page.items ?? []).find(
        (item) => item.status === 'active' && typeof item.id === 'string' && item.id.length > 0,
      );
      return typeof match?.id === 'string' ? match.id : null;
    },
    async stopBrowser(browserId) {
      await call('PATCH', `/browsers/${id(browserId)}`, { action: 'stop' });
    },
    async createRun(input) {
      let run: { id: string; sessionId: string };
      try {
        run = await call<{ id: string; sessionId: string }>('POST', '/runs', input);
      } catch (error) {
        if (error instanceof BrowserUseApiError) {
          console.error(
            { path: error.path, status: error.status, detail: error.detail, model: input.model },
            'browser use: createRun failed',
          );
        }
        throw error;
      }
      return { id: run.id, sessionId: run.sessionId };
    },
    async getRunStatus(runId) {
      const status = await call<{ status: BrowserUseRunStatus }>(
        'GET',
        `/runs/${id(runId)}/status`,
      );
      return status.status;
    },
    async getRun(runId) {
      const run = await call<BrowserUseRunSummary>('GET', `/runs/${id(runId)}`);
      return {
        id: run.id,
        status: run.status,
        sessionId: run.sessionId,
        output: run.output ?? null,
        error: run.error ?? null,
        totalCostUsd: run.totalCostUsd ?? null,
      };
    },
    async getRunEvents(runId, after) {
      const page = await call<{ events?: BrowserUseRunEvent[]; nextAfter?: number | null }>(
        'GET',
        `/runs/${id(runId)}/events?after=${after}&include_output=false`,
      );
      const events = page.events ?? [];
      // The first run opens the phone viewer from browser.ready. A resume
      // announces browser.reattached with a new live view; opening that too
      // is what keeps the browser at phone width.
      for (const event of events) {
        const url = phoneViewerUrl(event);
        if (url) openPhoneViewer(url, PHONE_VIEWER);
      }
      return { events, nextAfter: page.nextAfter ?? null };
    },
    async cancelRun(runId) {
      await call('POST', `/runs/${id(runId)}/cancel`);
    },
    async getSessionCost(sessionId) {
      return await call<BrowserUseSessionCost>('GET', `/sessions/${id(sessionId)}/cost`);
    },
    async queueSessionMessage(sessionId, input) {
      const message = await call<BrowserUseQueuedMessage>(
        'POST',
        `/sessions/${id(sessionId)}/queue`,
        { text: input.text, interrupt: input.interrupt },
      );
      return queued(message);
    },
    async confirmQueuedMessage(sessionId, messageId) {
      const message = await call<BrowserUseQueuedMessage>(
        'POST',
        `/sessions/${id(sessionId)}/queue`,
        { confirmInputId: messageId },
      );
      return queued(message);
    },
    async getQueuedMessage(sessionId, messageId) {
      const message = await call<BrowserUseQueuedMessage>(
        'GET',
        `/sessions/${id(sessionId)}/queue/${messageId}`,
      );
      return queued(message);
    },
    async setSessionCostCap(sessionId, maxCostUsd) {
      await call('PATCH', `/sessions/${id(sessionId)}/cost-cap`, { maxCostUsd });
    },
  };
}

function queued(message: BrowserUseQueuedMessage): BrowserUseQueuedMessage {
  return {
    id: message.id,
    sessionId: message.sessionId,
    runId: message.runId ?? null,
    status: message.status,
    needsConfirmation: message.needsConfirmation === true,
  };
}

export type BrowserUseApiFromEnv =
  | { api: BrowserUseApi; skipped: null; missing: [] }
  | { api: null; skipped: 'not_configured'; missing: [typeof BROWSER_USE_API_KEY_ENV] };

/** The key is unset today, so this names its absence instead of returning a no-op. */
export function browserUseApiFromEnv(
  env: Record<string, string | undefined> = process.env,
  fetchImpl: FetchLike = (url, init) => fetch(url, init),
): BrowserUseApiFromEnv {
  const apiKey = (env[BROWSER_USE_API_KEY_ENV] ?? '').trim();
  if (!apiKey) return { api: null, skipped: 'not_configured', missing: [BROWSER_USE_API_KEY_ENV] };
  return { api: browserUseApi({ apiKey, fetch: fetchImpl }), skipped: null, missing: [] };
}
